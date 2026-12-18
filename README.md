# coffeechat

Веб-мессенджер со сквозным шифрованием для закрытого круга.

> В разработке. Доступны личные чаты на MLS, регистрация по приглашению, PIN и офлайн-очередь. У каждого пользователя одно устройство. Очистка данных сайта приводит к потере локальных ключей и истории.
> Проект и библиотека ts-mls не проходили независимый аудит безопасности.

[English version](README.en.md)

## Как устроено

```mermaid
flowchart LR
    B[Браузер<br/>React + Web Worker] -- статика --> S[(Object Storage<br/>сайт)]
    B -- "HTTP API (ConnectRPC)" --> G[API Gateway]
    B <-- "WebSocket, кадры Protobuf" --> G
    G -- "запросы и события WS" --> C[Serverless Containers<br/>сервер на Go]
    C -- "Send API" --> G
    C --> Y[(YDB serverless)]
    T[Триггер бюджета] -. "бюджет исчерпан" .-> K[Контейнер-рубильник] -. "удаляет" .-> G
```

- Клиент шифрует текст в Web Worker. Сервер хранит зашифрованные сообщения и служебные данные, включая участников и порядок сообщений.
- Для staging и prod используются отдельные каталоги Yandex Cloud. Стоимость зависит от активности, числа диалогов и общих квот аккаунта.
- Ядро сервера (`server/internal/core`) не знает об облаке: база и транспорт подключаются через порты, локально вместо облака — YDB в Docker и WebSocket в памяти.

## Что внутри

| Папка              | Содержимое                                                                |
| ------------------ | ------------------------------------------------------------------------- |
| `proto/`           | Контракт клиента и сервера (Protobuf)                                     |
| `web/`             | Веб-клиент: React, TypeScript, Vite                                       |
| `packages/crypto/` | Web Worker, MLS и зашифрованное хранилище IndexedDB                       |
| `packages/proto/`  | Сгенерированные TypeScript-типы контракта                                 |
| `server/`          | Сервер на Go: ядро, порты, адаптеры YDB и транспорта, бинарники           |
| `deploy/`          | Terraform, спецификация шлюза, docker-compose, сборщик образа, скрипты CI |
| `.sourcecraft/`    | Конвейер CI/CD SourceCraft                                                |

## Что нужно для разработки

- Go 1.27 или новее
- Node.js 22 или новее и pnpm 12
- [Task](https://taskfile.dev) — запуск команд проекта (на Windows: `winget install Task.Task`)
- [golangci-lint](https://golangci-lint.run) 2.x
- Docker — для локальной базы YDB

Если модули Go качаются медленно (`proxy.golang.org` из России отвечает с перебоями):

```
go env -w GOPROXY="https://goproxy.cn|https://proxy.golang.org|direct"
```

## Запуск локально

```
pnpm install
task dev
```

Команда `task dev` запускает YDB в Docker, применяет миграции и открывает API на `http://localhost:8080`. Диагностика доступна по адресу `http://localhost:5173/?status`. Для чата настройте ключ администратора по [инструкции](deploy/README.md#вход-через-браузер). Для остановки нажмите Ctrl+C и выполните `task db:down`.

## Команды

```
task lint         # линтеры Go и TypeScript, buf lint, проверка форматирования
task test         # все тесты
task test:store   # контрактные тесты адаптера YDB (нужен Docker)
task fmt          # форматирование
task proto        # генерация кода из proto/
task --list       # все команды
```

## Облако и CI

- Стенд в своём каталоге Yandex Cloud разворачивается одной командой `task deploy ENV=staging` — что нужно один раз и как это устроено, описано в [`deploy/README.md`](deploy/README.md).
- CI в SourceCraft: pull request — линтеры, тесты, сборка; слияние в `main` — деплой на `staging` и зеркало на GitHub; тег `v*` из `main` — деплой на `prod`.
- Рубильники: `task stop ENV=<стенд>` выключает стенд вручную; при исчерпании бюджета это делает триггер бюджета сам.

## Решения

- **MLS (RFC 9420)** через ts-mls. Личные чаты автоматически обновляют ключи MLS. Лимит текста — 4096 байт UTF-8.
- **Yandex Cloud serverless** для HTTP API, WebSocket и хранения журнала.
- **Object Storage для сайта**: SourceCraft Sites запрещает Service Worker и Web Worker.
- **Serverless Containers, а не Cloud Functions**: в функциях только Go 1.23.
- **ConnectRPC** для HTTP API, двоичные кадры Protobuf для WebSocket.

## Лицензия

[MIT](LICENSE)
