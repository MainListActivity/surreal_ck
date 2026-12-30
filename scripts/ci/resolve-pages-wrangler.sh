#!/usr/bin/env bash
# 与 deploy-status-pages 使用同一固定版本。只在仓库内获取一次，临时站点直接启动已核验程序。
set -euo pipefail
package=$(sed -nE 's/^exec pnpm dlx (wrangler@[0-9]+\.[0-9]+\.[0-9]+) "\$@"$/\1/p' "$(dirname "$0")/wrangler-production.sh")
[[ "$package" =~ ^wrangler@[0-9]+\.[0-9]+\.[0-9]+$ ]]
binary=$(pnpm --package="$package" dlx which wrangler)
[[ "$binary" == /* && -x "$binary" ]]
version=$(WRANGLER_SEND_METRICS=false "$binary" --version)
[[ "$version" == "${package#*@}" ]]
printf '%s\n' "$binary"
