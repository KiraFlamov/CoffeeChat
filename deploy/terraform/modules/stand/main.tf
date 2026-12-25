# Один стенд: всё, что нужно серверу и фронтенду в одном каталоге Yandex Cloud.
# Каталог берётся из настроек провайдера (переменная окружения YC_FOLDER_ID).

data "yandex_client_config" "this" {}

# Защита от ошибки в .secrets/<стенд>.env: если YC_FOLDER_ID указывает на чужой каталог,
# план останавливается здесь и ничего не создаёт.
data "yandex_resourcemanager_folder" "this" {
  folder_id = data.yandex_client_config.this.folder_id

  lifecycle {
    postcondition {
      condition     = self.name == var.folder_name
      error_message = "Стенд должен разворачиваться в каталоге «${var.folder_name}», а YC_FOLDER_ID указывает на каталог «${self.name}». Проверь файл .secrets/<стенд>.env."
    }
  }
}

locals {
  folder_id      = data.yandex_resourcemanager_folder.this.id
  name           = "coffeechat"
  storage_origin = "https://${var.web_bucket}.website.yandexcloud.net"
  web_origin     = var.frontend_gateway != "" ? var.frontend_gateway : local.storage_origin
  # Контейнер и шлюз создаются, только когда в реестре уже есть образ.
  deploy_app = var.image_tag != ""
  # Шлюз — единственный вход снаружи. Без него контейнер и база на месте, но недоступны.
  deploy_gateway = local.deploy_app && var.gateway_enabled
  # Рубильник по бюджету (ADR-005) нужен, только пока есть шлюз, который можно удалить.
  deploy_killswitch = local.deploy_gateway && var.billing_account_id != "" && var.budget_id != ""
  image_repo        = "cr.yandex/${yandex_container_registry.this.id}/${local.name}"
}

# --- Сервисные аккаунты ---------------------------------------------------

# Имя сервисного аккаунта должно быть уникальным во всём облаке, а не в каталоге,
# поэтому в имени есть стенд.

# От его имени работает сервер: ходит в базу, в Send API и скачивает свой образ.
resource "yandex_iam_service_account" "app" {
  name        = "sa-app-${var.folder_name}"
  description = "Сервер coffeechat в Serverless Containers"
}

# От его имени шлюз вызывает контейнер. Других прав у него нет.
resource "yandex_iam_service_account" "gateway" {
  name        = "sa-gateway-${var.folder_name}"
  description = "API Gateway coffeechat: вызов контейнера"
}

# Рубильник: от его имени триггер бюджета вызывает контейнер-рубильник, а тот удаляет шлюз.
# Права — только на свой контейнер и свой шлюз.
resource "yandex_iam_service_account" "killswitch" {
  name        = "sa-killswitch-${var.folder_name}"
  description = "Рубильник coffeechat: удаляет шлюз при исчерпании бюджета (ADR-005)"
}

# --- База -----------------------------------------------------------------

resource "yandex_ydb_database_serverless" "this" {
  name                = local.name
  deletion_protection = var.deletion_protection

  serverless_database {
    # Предел хранилища в гигабайтах. Бесплатно — 1 ГБ: больше база вырасти не сможет.
    storage_size_limit = 1
  }
}

# Права сервера только на эту базу, а не на все базы каталога.
resource "yandex_ydb_database_iam_member" "app" {
  database_id = yandex_ydb_database_serverless.this.id
  role        = "ydb.editor"
  member      = "serviceAccount:${yandex_iam_service_account.app.id}"
}

# --- Реестр образов -------------------------------------------------------

resource "yandex_container_registry" "this" {
  name = local.name
}

resource "yandex_container_repository" "server" {
  name = "${yandex_container_registry.this.id}/${local.name}"
}

# Хранение образов платное: держим только последние.
resource "yandex_container_repository_lifecycle_policy" "server" {
  name          = "keep-last-images"
  status        = "active"
  repository_id = yandex_container_repository.server.id

  rule {
    description  = "Оставлять 5 последних образов с тегом"
    tag_regexp   = ".*"
    retained_top = 5
  }

  rule {
    description   = "Удалять образы без тега через двое суток"
    untagged      = true
    expire_period = "48h"
  }
}

resource "yandex_container_registry_iam_binding" "puller" {
  registry_id = yandex_container_registry.this.id
  role        = "container-registry.images.puller"
  members     = ["serviceAccount:${yandex_iam_service_account.app.id}"]
}

# --- Сервер ---------------------------------------------------------------

# Send API шлюза: роль выдаётся на каталог (проверено на разведке, ADR-002).
resource "yandex_resourcemanager_folder_iam_member" "app_websocket_writer" {
  folder_id = local.folder_id
  role      = "api-gateway.websocketWriter"
  member    = "serviceAccount:${yandex_iam_service_account.app.id}"
}

resource "yandex_serverless_container" "server" {
  count = local.deploy_app ? 1 : 0

  name               = local.name
  memory             = 128
  cores              = 1
  core_fraction      = 100
  execution_timeout  = "10s"
  concurrency        = var.container_concurrency
  service_account_id = yandex_iam_service_account.app.id

  # Grant the runtime account access to this specific secret before rollout.
  dynamic "secrets" {
    for_each = var.activity.push[*]
    content {
      id                   = secrets.value.id
      version_id           = secrets.value.version_id
      key                  = "vapid"
      environment_variable = "COFFEECHAT_VAPID_PRIVATE"
    }
  }

  runtime {
    type = "http"
  }

  image {
    url = "${local.image_repo}:${var.image_tag}"
    environment = merge({
      YDB_DSN = yandex_ydb_database_serverless.this.ydb_full_endpoint
      }, var.frontend_gateway == "" ? {} : {
      COFFEECHAT_STATIC_ORIGIN = local.storage_origin
      }, var.admin_public_key == "" ? {} : {
      COFFEECHAT_ADMIN_PUBLIC_KEY = var.admin_public_key
      COFFEECHAT_WEB_ORIGIN       = local.web_origin
      }, var.activity.online ? { COFFEECHAT_ONLINE = "1" } : {},
      var.activity.typing ? { COFFEECHAT_TYPING = "1" } : {},
      var.activity.push != null ? {
        COFFEECHAT_PUSH          = "1"
        COFFEECHAT_VAPID_CONTACT = local.web_origin
    } : {})
  }

  # Права должны быть выданы до первого запуска контейнера.
  depends_on = [
    yandex_container_registry_iam_binding.puller,
    yandex_ydb_database_iam_member.app,
    yandex_resourcemanager_folder_iam_member.app_websocket_writer,
  ]
}

resource "yandex_serverless_container_iam_member" "gateway_invoker" {
  count = local.deploy_app ? 1 : 0

  container_id = yandex_serverless_container.server[0].id
  role         = "serverless-containers.containerInvoker"
  member       = "serviceAccount:${yandex_iam_service_account.gateway.id}"
}

# --- Шлюз -----------------------------------------------------------------

resource "yandex_api_gateway" "this" {
  count = local.deploy_gateway ? 1 : 0

  name = local.name
  spec = templatefile("${path.module}/../../../gateway.yaml", {
    web_origin    = local.web_origin
    container_id  = yandex_serverless_container.server[0].id
    gateway_sa_id = yandex_iam_service_account.gateway.id
    serve_web     = var.frontend_gateway != ""
    auth_enabled  = var.admin_public_key != ""
  })

  depends_on = [yandex_serverless_container_iam_member.gateway_invoker]
}

# --- Рубильник по бюджету (ADR-005) ---------------------------------------

# Тот же образ, что у сервера: с переменной KILLSWITCH_GATEWAY_ID бинарник работает
# рубильником. Снаружи контейнер недоступен: вызвать его может только триггер.
resource "yandex_serverless_container" "killswitch" {
  count = local.deploy_killswitch ? 1 : 0

  name               = "${local.name}-killswitch"
  memory             = 128
  cores              = 1
  core_fraction      = 100
  execution_timeout  = "30s"
  concurrency        = 1
  service_account_id = yandex_iam_service_account.killswitch.id

  runtime {
    type = "http"
  }

  image {
    url = "${local.image_repo}:${var.image_tag}"
    environment = {
      KILLSWITCH_GATEWAY_ID = yandex_api_gateway.this[0].id
    }
  }

  depends_on = [yandex_resourcemanager_folder_iam_member.killswitch_puller]
}

# Рубильник запускается из того же образа, значит ему нужно чтение реестра.
# Роль на каталог, а не на реестр: у реестра в провайдере 0.248.0 есть только
# authoritative binding, и он падает с ошибкой провайдера («Value Conversion Error»),
# если в списке участников аккаунт, который создаётся в том же apply (CI 26.11.2026).
# В каталоге стенда один реестр, так что права те же.
resource "yandex_resourcemanager_folder_iam_member" "killswitch_puller" {
  folder_id = local.folder_id
  role      = "container-registry.images.puller"
  member    = "serviceAccount:${yandex_iam_service_account.killswitch.id}"
}

# Удалять можно только шлюз своего стенда.
resource "yandex_api_gateway_iam_member" "killswitch" {
  count = local.deploy_killswitch ? 1 : 0

  api_gateway_id = yandex_api_gateway.this[0].id
  role           = "api-gateway.editor"
  member         = "serviceAccount:${yandex_iam_service_account.killswitch.id}"
}

resource "yandex_serverless_container_iam_member" "killswitch_invoker" {
  count = local.deploy_killswitch ? 1 : 0

  container_id = yandex_serverless_container.killswitch[0].id
  role         = "serverless-containers.containerInvoker"
  member       = "serviceAccount:${yandex_iam_service_account.killswitch.id}"
}

# Триггер срабатывает на каждом пороге бюджета; шлюз удаляется, только когда
# расход дошёл до суммы бюджета (решает сам рубильник, killswitch.ShouldTrip).
resource "yandex_serverless_triggers" "budget" {
  count = local.deploy_killswitch ? 1 : 0

  name        = "${local.name}-budget-killswitch"
  description = "Исчерпан бюджет — удалить шлюз стенда (ADR-005)"

  source = {
    billing_budget = {
      billing_account_id = var.billing_account_id
      budget_id          = var.budget_id
    }
  }

  action = [{
    invoke_container = {
      container_id       = yandex_serverless_container.killswitch[0].id
      service_account_id = yandex_iam_service_account.killswitch.id
    }
    retry_policy = {
      retry_attempts = 5
      interval       = "30s"
    }
  }]

  depends_on = [
    yandex_serverless_container_iam_member.killswitch_invoker,
    yandex_api_gateway_iam_member.killswitch,
  ]
}

# --- Фронтенд -------------------------------------------------------------

# Публичный бакет со статическими файлами сборки. Список объектов закрыт.
resource "yandex_storage_bucket" "web" {
  bucket    = var.web_bucket
  folder_id = local.folder_id
  # Предел размера 100 МБ: сборка занимает меньше 1 МБ, а предел защищает от случайных расходов.
  max_size = 104857600

  anonymous_access_flags {
    read        = true
    list        = false
    config_read = false
  }

  website {
    index_document = "index.html"
    error_document = "index.html"
  }
}
