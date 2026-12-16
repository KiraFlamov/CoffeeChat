#!/usr/bin/env bash
# До получения облачных прав проверяем только открытый ключ из коммита.
set -euo pipefail
pub=deploy/terraform/envs/prod/admin.pub
if [[ ! -f "$pub" ]]; then
  echo "Для релиза нужен открытый ключ Ed25519 в $pub" >&2
  exit 1
fi
key=$(tr -d '\r' < "$pub")
if [[ ! "$key" =~ ^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$ ]] ||
   [[ "$key" == AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA ]] ||
   grep -Fq -- "$key" deploy/terraform/envs/staging/main.tf; then
  echo "Нужен отдельный публичный ключ prod, 32 байта в base64url без заполнения" >&2
  exit 1
fi
