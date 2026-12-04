#!/usr/bin/env bash
# Стенд MLS WG с бинарником OpenMLS и npm-сборкой ts-mls из packages/crypto.
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
package="$root/packages/crypto/node_modules/ts-mls"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

ts_mls_commit=2d8d5db7f471d175d92ef9d1911b169915414b10
runner_commit=cfd450286d1bfd9cd2519b95c80f9771f94a5b1a
openmls_commit=6b85f0edc560b4fe0f5b9266092947a774614f3f

checkout() {
  local url=$1 commit=$2 dir=$3
  git init -q "$dir"
  git -C "$dir" fetch --quiet --depth=1 "$url" "$commit"
  git -C "$dir" checkout --quiet --detach "$commit"
}

checkout https://github.com/LukaJCB/ts-mls.git "$ts_mls_commit" "$work/ts-mls"
cd "$work/ts-mls"
expected=$(node -p "require('./package.json').version")
installed=$(node -p "require(process.argv[1]).version" "$package/package.json")
if [[ "$installed" != "$expected" ]]; then
  echo "Установлен ts-mls $installed, стенд закреплён на $expected" >&2
  exit 1
fi

pnpm install --frozen-lockfile --ignore-scripts
pnpm --dir interop install --ignore-workspace --frozen-lockfile --ignore-scripts

# Закреплённый upstream-адаптер импортирует в том числе внутренние модули.
# Направляем все его импорты на скомпилированный npm-пакет, сохраняя зависимости стенда.
cp -a "$package/dist/src" published
sed -i 's|../../src/|../../published/|g' interop/src/*.ts

mkdir "$work/bin"
export GOBIN="$work/bin"
go install google.golang.org/protobuf/cmd/protoc-gen-go@v1.33.0
go install google.golang.org/grpc/cmd/protoc-gen-go-grpc@v1.3.0
export PATH="$GOBIN:$PATH"

runner="$work/mls-implementations"
checkout https://github.com/mlswg/mls-implementations.git "$runner_commit" "$runner"
proto="$runner/interop/proto"
protoc -I "$proto" --go_out="$proto" --go_opt=paths=source_relative \
  --go-grpc_out="$proto" --go-grpc_opt=paths=source_relative "$proto/mls_client.proto"
(cd "$runner" && go build -mod=mod -o "$work/bin/test-runner" ./interop/test-runner)

openmls="$work/openmls"
checkout https://github.com/openmls/openmls.git "$openmls_commit" "$openmls"
cp interop/openmls.Cargo.lock "$openmls/Cargo.lock"
cargo +1.92.0 build --locked --manifest-path "$openmls/Cargo.toml" -p interop_client

MLS_INTEROP_RUNNER="$work/bin/test-runner" \
  OPENMLS_INTEROP_CLIENT="$openmls/target/debug/interop_client" \
  INTEROP_REFERENCE=openmls \
  INTEROP_RESULTS_DIR="$work/results" \
  pnpm test:interop || {
    for log in "$work"/results/*.log; do
      if [[ -f "$log" ]]; then tail -n 40 "$log"; fi
    done
    exit 1
  }
