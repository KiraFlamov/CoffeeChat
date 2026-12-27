mock_provider "yandex" {
  mock_data "yandex_resourcemanager_folder" {
    defaults = { name = "prod" }
  }
}

variables {
  folder_name      = "prod"
  web_bucket       = "example"
  image_tag        = "test"
  gateway_enabled  = false
  admin_public_key = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
}

run "default_off" {
  command = plan
  assert {
    condition = length(yandex_serverless_container.server[0].secrets) == 0 && alltrue([
      for flag in ["COFFEECHAT_PUSH", "COFFEECHAT_ONLINE", "COFFEECHAT_TYPING"] :
      !contains(keys(one(yandex_serverless_container.server[0].image).environment), flag)
    ])
    error_message = "Unexpected activity configuration"
  }
}

run "secret_reference" {
  command = plan
  variables {
    activity = { online = true, typing = false, push = { id = "test", version_id = "v1" } }
  }
  assert {
    condition = (
      one(yandex_serverless_container.server[0].secrets).environment_variable == "COFFEECHAT_VAPID_PRIVATE" &&
      one(yandex_serverless_container.server[0].secrets).version_id == "v1" &&
      one(yandex_serverless_container.server[0].image).environment.COFFEECHAT_PUSH == "1" &&
      one(yandex_serverless_container.server[0].image).environment.COFFEECHAT_ONLINE == "1" &&
      !contains(keys(one(yandex_serverless_container.server[0].image).environment), "COFFEECHAT_TYPING")
    )
    error_message = "Unexpected Lockbox binding or activity flags"
  }
}
