#!/usr/bin/env bash
# Cloudflare 的实际发布与发布前 Pages 路由验收从同一处取版本。
set -euo pipefail
exec pnpm dlx wrangler@4.135.0 "$@"
