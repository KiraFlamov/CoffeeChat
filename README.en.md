# coffeechat

An end-to-end encrypted messenger for a small private group: a website and a PWA. The server stores and relays ciphertext only.

> Work in progress. Stage 0 (scaffolding) is complete: the pipeline from repository to cloud works; there is no encryption or messaging yet.
> Neither this project nor the ts-mls library has had an independent security audit.

[Русская версия](README.md)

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

- The server is a "dumb" relay: from stage 1 it stores and forwards MLS ciphertext only.
- Everything runs on the Yandex Cloud free tier. Two stands, `staging` and `prod`, each in its own folder.
- The server core (`server/internal/core`) knows nothing about the cloud: the database and transport plug in through ports. Locally, YDB runs in Docker and WebSocket runs in memory.

## Layout

| Directory          | Contents                                                           |
| ------------------ | ------------------------------------------------------------------ |
| `proto/`           | Client–server contract (Protobuf)                                  |
| `web/`             | Web client: React, TypeScript, Vite                                |
| `packages/crypto/` | All client-side cryptography (a Web Worker stub for now)           |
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

`task dev` starts YDB in Docker, applies migrations, runs the server at `http://localhost:8080` and the page at `http://localhost:5173`. The "System status" page should show five green rows: HTTP API, database, WebSocket (two ways) and workers. Stop with Ctrl+C; stop the database with `task db:down`.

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

- **MLS (RFC 9420)** via ts-mls: group E2EE with forward secrecy and post-compromise security (from stage 1).
- **Yandex Cloud serverless** instead of a VPS: works from Russia and is free for 10 users.
- **Object Storage for the website**: SourceCraft Sites forbids Service Workers and Web Workers.
- **Serverless Containers, not Cloud Functions**: functions only support Go 1.23.
- **ConnectRPC** for the HTTP API, binary Protobuf frames for WebSocket.

## License

[MIT](LICENSE)
