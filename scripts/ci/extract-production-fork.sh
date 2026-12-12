#!/usr/bin/env bash
# 提取生产当前钉住的 SurrealDB fork linux/amd64 二进制。`.env.example` 的 receipt digest
# 是唯一生产版本来源；当前 .5 由 OCI 资产直接装入生产、GHCR 尚无该 digest，因此 CI
# 使用本仓 release 里的镜像资产作传输镜像。digest、归档 hash、解压 hash、version 全部钉死。
set -euo pipefail

output="${1:?usage: extract-production-fork.sh <output-path>}"
repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
line="$(grep -E '^# ghcr\.io/mainlistactivity/surrealdb-native-quota@sha256:[0-9a-f]{64}$' "$repo_root/.env.example" | head -1 || true)"
if [ -z "$line" ]; then
  echo ".env.example 缺少生产 fork receipt digest 记录" >&2
  exit 1
fi
image="${line#'# '}"
expected_image="ghcr.io/mainlistactivity/surrealdb-native-quota@sha256:67877ed98c0dceac01c4f5505cb99ea86a90402fef9b2e515e84805693b58bc2"
if [ "$image" != "$expected_image" ]; then
  echo "CI fork mirror 只接受当前生产 .5 digest：$image" >&2
  exit 1
fi

repo="${GITHUB_REPOSITORY:-MainListActivity/surreal_ck}"
work="$(mktemp -d /tmp/native-quota-mirror.XXXXXX)"
trap 'rm -rf "$work"' EXIT
mkdir "$work/download" "$work/extract"
gh release download native-quota-runtime-4.0.1-native-quota.5 \
  --repo "$repo" --dir "$work/download" \
  --pattern surreal-native-quota.linux-amd64.tgz
echo "52bc7dd522ad018968691f3c4be2d2fb399d62e922b11091a249a83a607a0f48  $work/download/surreal-native-quota.linux-amd64.tgz" | sha256sum -c -
tar -xzf "$work/download/surreal-native-quota.linux-amd64.tgz" -C "$work/extract" surreal
echo "f86825b3033f68d95f54e64071a43757b4ede682e2d5f04559bd317b3ecca48a  $work/extract/surreal" | sha256sum -c -
install -m 0755 "$work/extract/surreal" "$output"
version="$("$output" version)"
printf '%s\n' "$version"
printf '%s\n' "$version" | grep -F '4.0.1-native-quota.5+sha.34b789f56a49' >/dev/null
