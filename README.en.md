# coffeechat

A web messenger with end-to-end encryption for a small private group.

> Work in progress. One-to-one MLS chats support invitations, a local PIN and an offline queue. Each user has one device. Clearing site data removes local keys and history.
> Neither this project nor the ts-mls library has had an independent security audit.

[Русская версия](README.md)

## On your phone

Open the chat online and add it to your home screen from the browser menu. On iPhone, choose **Share → Add to Home Screen**. Once the app shell is cached, you can unlock saved history offline with your PIN. Finish composing messages before updating. Drafts live in the open tab's memory.

Settings let you choose a theme, set a display name and control presence and typing indicators independently. Peers receive your name in new MLS messages. Indicators and notifications depend on server configuration. Web Push displays “Новое сообщение” (New message) on the lock screen without the sender's name or message text.

## Groups and message actions

Close older CoffeeChat tabs, sign in, and select **Enable groups and new messages → Upgrade this device** on each device. Older clients cannot read the new format. A direct chat switches formats when both participants enable support.

Enter one to nine other device IDs to create a group. The owner manages membership and transfers ownership before leaving. Review recipients before sending a draft or an edit after membership changes. New members cannot fetch earlier journal entries.

Use the message menu to reply, react, edit or delete. Members may keep copies. Turning off read receipts in the group list keeps delivery receipts enabled. The server sees membership, roles, timing and traffic volume. MLS protects group titles, message contents and receipts.

The client batches delivery and read receipts for 5 seconds in direct chats and groups of up to four people, or 30 seconds in groups of five or more. It sends the batch early after 20 incoming events. Messages are sent immediately.

For the full scheduling test, set `VITE_CHAOS=full` and run `pnpm --filter @coffeechat/crypto test groups.test.ts -t chaos`. Each run uses fresh MLS randomness.

## Architecture

```mermaid
flowchart LR
    B[Browser<br/>React + Web Worker] -- static files --> S[(Object Storage<br/>website)]
    B -- "HTTP API (ConnectRPC)" --> G[API Gateway]
    B <-- "WebSocket, Protobuf frames" --> G
    G -- "requests and WS events" --> C[Serverless Containers<br/>Go server]
    C -- "Send API" --> G
    C --> Y[(YDB serverless)]
    T[Budget trigger] -. "budget exhausted" .-> K[Kill-switch container] -. "deletes" .-> G
```

- A Web Worker encrypts message text. The server stores ciphertext and metadata, including chat membership and message order.
- Staging and production use separate Yandex Cloud folders. Costs depend on activity, chat count and shared account quotas.
- The server core (`server/internal/core`) knows nothing about the cloud: the database and transport plug in through ports. Locally, YDB runs in Docker and WebSocket runs in memory.

## Layout

| Directory          | Contents                                                           |
| ------------------ | ------------------------------------------------------------------ |
| `proto/`           | Client–server contract (Protobuf)                                  |
| `web/`             | Web client: React, TypeScript, Vite                                |
| `packages/crypto/` | Web Worker, MLS and encrypted IndexedDB storage                    |
| `packages/proto/`  | Generated TypeScript types for the contract                        |
| `server/`          | Go server: core, ports, YDB and transport adapters, binaries       |
| `deploy/`          | Terraform, gateway spec, docker-compose, image builder, CI scripts |
| `.sourcecraft/`    | SourceCraft CI/CD pipeline                                         |

## Requirements

- Go 1.27 or newer
- Node.js 22 or newer, and pnpm 12
- [Task](https://taskfile.dev) to run project commands (on Windows: `winget install Task.Task`)
- [golangci-lint](https://golangci-lint.run) 2.x
- Docker, for the local YDB database

## Run locally

```
pnpm install
task dev
```

Run `task dev` to start YDB in Docker, apply migrations and serve the API at `http://localhost:8080`. Visit `http://localhost:5173/?status` for diagnostics. Configure an administrator key for chat as described in the [deployment guide](deploy/README.md#вход-через-браузер). Stop with Ctrl+C and run `task db:down`.

## Commands

```
task lint         # Go and TypeScript linters, buf lint, formatting check
task test         # all tests
task test:store   # YDB adapter contract tests (requires Docker)
task fmt          # format code
task proto        # generate code from proto/
task --list       # all commands
```

## Cloud and CI

- A stand is deployed into its own Yandex Cloud folder with `task deploy ENV=staging`; one-time setup is described in [`deploy/README.md`](deploy/README.md) (in Russian).
- CI in SourceCraft: pull requests run linters, tests and builds; merging into `main` deploys `staging` and mirrors to GitHub; a `v*` tag on a `main` commit deploys `prod`.
- Kill switches: `task stop ENV=<stand>` turns a stand off by hand; a budget trigger does it automatically when the budget is exhausted.

## Decisions

- **MLS (RFC 9420)** via ts-mls. Direct chats rotate MLS keys automatically and accept up to 4096 bytes of UTF-8 text.
- **Yandex Cloud serverless** for HTTP, WebSocket and journal storage.
- **Object Storage for the website**: SourceCraft Sites forbids Service Workers and Web Workers.
- **Serverless Containers, not Cloud Functions**: functions only support Go 1.23.
- **ConnectRPC** for the HTTP API, binary Protobuf frames for WebSocket.

## License

[MIT](LICENSE)
