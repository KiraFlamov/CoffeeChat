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
  default = { online = false, typing = false }
}

variable "folder_name" {
  description = "Имя каталога Yandex Cloud, в котором должен жить стенд. Защита от запуска не в том каталоге."
  type        = string
}

variable "web_bucket" {
  description = "Имя бакета фронтенда. От него зависит адрес сайта и разрешённый origin в CORS."
  type        = string
}

variable "image_tag" {
  description = "Тег образа сервера в реестре. Пустая строка — контейнер и шлюз не создаются (первый запуск, когда образа ещё нет)."
  type        = string
  default     = ""
}

variable "gateway_enabled" {
  description = "false — шлюз удаляется: стенд недоступен снаружи и не тратит деньги на запросы. Рубильник на случай накрутки."
  type        = bool
  default     = true
}

variable "deletion_protection" {
  description = "Защита базы от удаления."
  type        = bool
  default     = false
}

variable "container_concurrency" {
  description = "Сколько запросов один экземпляр контейнера обрабатывает одновременно."
  type        = number
  default     = 8
}

variable "billing_account_id" {
  description = "Платёжный аккаунт, бюджет которого включает рубильник (ADR-005). Пусто — рубильника нет."
  type        = string
  default     = ""
}

variable "budget_id" {
  description = "Бюджет, при исчерпании которого рубильник удаляет шлюз. Создаётся вручную в консоли биллинга."
  type        = string
  default     = ""
}
variable "admin_public_key" {
  description = "Открытый ключ Ed25519 админа в base64url без заполнения. Пустое значение отключает авторизацию."
  type        = string
  default     = ""

  validation {
    condition     = var.admin_public_key == "" || can(regex("^[A-Za-z0-9_-]{43}$", var.admin_public_key))
    error_message = "Укажите открытый ключ Ed25519 в base64url без заполнения."
  }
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
