#!/usr/bin/env bash
# 发布链自举：幂等确保 RUM 的 D1 数据库存在并注入 database_id，再应用 schema。
# 用 CI 已有 CLOUDFLARE_API_TOKEN/CLOUDFLARE_ACCOUNT_ID，无需任何人工 dashboard 操作。
# token 权限不足时以明确报错失败（阻塞项升级给用户），绝不静默跳过。
set -euo pipefail

DB_NAME="sck-rum"
WRANGLER="pnpm dlx wrangler@4.135.0"
CONFIG_IN="wrangler.jsonc"
CONFIG_OUT="wrangler.deploy.jsonc"

list_ids() {
  $WRANGLER d1 list --json 2>/dev/null | node -e "
    let data = '';
    process.stdin.on('data', (c) => data += c).on('end', () => {
      try {
        const rows = JSON.parse(data);
        for (const row of rows) if (row.name === '$DB_NAME') console.log(row.uuid);
      } catch { /* ignore */ }
    });
  "
}

DB_ID="$(list_ids || true)"
if [ -z "$DB_ID" ]; then
  echo "== creating D1 database $DB_NAME"
  create_out="$($WRANGLER d1 create "$DB_NAME" 2>&1)" || {
    echo "::error::wrangler d1 create 失败——CF token 可能缺 D1 权限（阻塞项）：$create_out"
    exit 1
  }
  echo "$create_out"
  DB_ID="$(echo "$create_out" | grep -oE '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' | head -1)"
  if [ -z "$DB_ID" ]; then
    DB_ID="$(list_ids || true)"
  fi
fi
if [ -z "$DB_ID" ]; then
  echo "::error::无法确定 $DB_NAME 的 database_id"
  exit 1
fi
echo "== D1 $DB_NAME id=$DB_ID"

# 生成注入 database_id 的部署配置（不改动仓库里的 wrangler.jsonc）
node -e "
  const fs = require('fs');
  const src = fs.readFileSync('$CONFIG_IN', 'utf8');
  const stripped = src.replace(/\"d1_databases\"[^]*?\],\n/, '');
  const injected = stripped.replace(
    /(\"name\": \"surreal-ck-hono-edge\",)/,
    '\$1\n  \"d1_databases\": [\n    { \"binding\": \"RUM_D1\", \"database_name\": \"$DB_NAME\", \"database_id\": \"$DB_ID\" }\n  ],'
  );
  if (!injected.includes('$DB_ID')) { console.error('inject failed'); process.exit(1); }
  fs.writeFileSync('$CONFIG_OUT', injected);
"
echo "== config injected -> $CONFIG_OUT"

# 幂等应用 schema
$WRANGLER d1 execute "$DB_NAME" --remote --file cloudflare/rum-schema.sql --config "$CONFIG_OUT" --yes 2>&1 | tail -2
echo "== schema applied"
