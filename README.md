# coffeechat

Мессенджер со сквозным шифрованием для закрытого круга: сайт и PWA. Сервер хранит и пересылает только шифротекст.

> Проект в разработке. Этап 0 — каркас — завершён: конвейер от репозитория до облака работает, шифрования и переписки ещё нет.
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

- Сервер — «тупой» ретранслятор: на этапе 1 он будет хранить и пересылать только шифротекст MLS.
- Всё работает в бесплатном уровне Yandex Cloud. Два стенда — `staging` и `prod`, каждый в своём каталоге.
- Ядро сервера (`server/internal/core`) не знает об облаке: база и транспорт подключаются через порты, локально вместо облака — YDB в Docker и WebSocket в памяти.

## Что внутри

| Папка              | Содержимое                                                                |
| ------------------ | ------------------------------------------------------------------------- |
| `proto/`           | Контракт клиента и сервера (Protobuf)                                     |
| `web/`             | Веб-клиент: React, TypeScript, Vite                                       |
| `packages/crypto/` | Вся криптография клиента (пока заглушка в Web Worker)                     |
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

`task dev` поднимает YDB в Docker, применяет миграции, запускает сервер на `http://localhost:8080` и страницу на `http://localhost:5173`. На странице «Состояние системы» должны гореть пять зелёных строк: HTTP API, база, WebSocket двумя способами и воркеры. Остановка — Ctrl+C, базу — `task db:down`.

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

- **MLS (RFC 9420)** через ts-mls: групповое E2EE с forward secrecy и post-compromise security (с этапа 1).
- **Yandex Cloud serverless** вместо VPS: работает из России и бесплатен на 10 пользователей.
- **Object Storage для сайта**: SourceCraft Sites запрещает Service Worker и Web Worker.
- **Serverless Containers, а не Cloud Functions**: в функциях только Go 1.23.
- **ConnectRPC** для HTTP API, двоичные кадры Protobuf для WebSocket.

## Лицензия

[MIT](LICENSE)
