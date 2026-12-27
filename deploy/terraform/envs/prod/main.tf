# Стенд prod. Запуск — через task (см. deploy/README.md), а не terraform напрямую:
# task подставляет токен и ключи из .secrets/prod.env.

terraform {
  required_version = ">= 1.10"

  required_providers {
    yandex = {
      source  = "yandex-cloud/yandex"
      version = "0.248.0"
    }
  }

  # State хранится в приватном бакете Object Storage, отдельном для каждого стенда.
  # Ключи доступа — переменные окружения AWS_ACCESS_KEY_ID и AWS_SECRET_ACCESS_KEY.
  backend "s3" {
    endpoints = {
      s3 = "https://storage.yandexcloud.net"
    }
    bucket = "coffeechat-tfstate-prod"
    key    = "terraform.tfstate"
    region = "ru-central1"

    skip_region_validation      = true
    skip_credentials_validation = true
    skip_requesting_account_id  = true
    skip_s3_checksum            = true
  }
}

# Облако, каталог и токен — из переменных окружения YC_CLOUD_ID, YC_FOLDER_ID, YC_TOKEN.
provider "yandex" {}

variable "image_tag" {
  description = "Тег образа сервера. Пусто — контейнер и шлюз не создаются."
  type        = string
  default     = ""
}

variable "gateway_enabled" {
  description = "false — шлюз удаляется (task stop). Включить обратно — task start."
  type        = bool
  default     = true
}

# Рубильник по бюджету (ADR-005). ID не секретные: платёжный аккаунт — в консоли
# биллинга, бюджет — там же, раздел «Бюджеты». Пусто — рубильника нет.
variable "billing_account_id" {
  type    = string
  default = "dn2jtdny6d4ig3aqjwzd" # account-canyon-4639
}

variable "budget_id" {
  type    = string
  default = "dn2egu997m9m9hhq6egq" # бюджет 100 ₽ в месяц, пороги 50/80/100 %
}

variable "activity" {
  description = "Independent activity flags and an optional reference to a Lockbox version containing the vapid key."
  type = object({
    online = bool
    typing = bool
    push = optional(object({
      id         = string
      version_id = string
    }))
  })
  default = {
    online = true
    typing = true
    push = {
      id         = "e6qbshjrfml22fbgh2m2"
      version_id = "e6q0r8bvl7og8sf25ka8"
    }
  }
}

module "stand" {
  activity = var.activity
  source   = "../../modules/stand"

  folder_name         = "prod"
  frontend_gateway    = var.frontend_gateway
  admin_public_key    = fileexists("${path.module}/admin.pub") ? trimspace(file("${path.module}/admin.pub")) : ""
  web_bucket          = "coffeechat"
  image_tag           = var.image_tag
  gateway_enabled     = var.gateway_enabled
  billing_account_id  = var.billing_account_id
  budget_id           = var.budget_id
  deletion_protection = true
}

# Бакет фронтенда создаёт Terraform. Вручную созданный бакет с этим именем лежал
# в каталоге staging; 16.11.2026 он пересоздан в каталоге prod.

output "api_url" {
  value = module.stand.api_url
}

output "ws_url" {
  value = module.stand.ws_url
}

output "image_tag" {
  value = module.stand.image_tag
}

output "gateway_enabled" {
  value = module.stand.gateway_enabled
}

output "gateway_id" {
  value = module.stand.gateway_id
}

output "killswitch_enabled" {
  value = module.stand.killswitch_enabled
}

output "web_url" {
  value = module.stand.web_url
}

output "deploy_env" {
  value = module.stand.deploy_env
}

output "web_env" {
  value = module.stand.web_env
}

variable "frontend_gateway" {
  description = "HTTPS-адрес действующего шлюза для раздачи клиента с защитными заголовками."
  type        = string
  default     = ""
  validation {
    condition     = var.frontend_gateway == "" || can(regex("^https://[a-z0-9.-]+[.]apigw[.]yandexcloud[.]net$", var.frontend_gateway))
    error_message = "Ожидается HTTPS-адрес API Gateway."
  }
}
