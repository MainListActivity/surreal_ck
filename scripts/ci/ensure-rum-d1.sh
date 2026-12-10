#!/usr/bin/env bash
# 发布链自举：幂等确保 RUM 的 D1 数据库存在并注入 database_id，再应用 schema。
# 用 CI 已有 CLOUDFLARE_API_TOKEN/CLOUDFLARE_ACCOUNT_ID，无需任何人工 dashboard 操作。
#
# 非阻塞设计（裁决要求）：自举任何一步失败都不得阻塞整条发布——
# 回退为无 RUM_D1 绑定的配置继续部署，/rum 端点降级为 204 丢弃，
# 应用与 origin 照常发布；以 ::warning:: 注解形式发出明确告警。
# 注意：不用 set -e（函数经 if 调用时 -e 静默失效），每个关键步骤显式检查。
set -uo pipefail

DB_NAME="sck-rum"
WRANGLER="pnpm dlx wrangler@4.135.0"
CONFIG_IN="wrangler.jsonc"
CONFIG_OUT="wrangler.deploy.jsonc"

fallback() {
  echo "::warning::RUM D1 自举失败（$1）——本次部署不带 RUM_D1 绑定，/rum 端点降级为 204 丢弃；应用与 origin 发布不受影响。请检查 CF token 的 D1 权限。"
  cp "$CONFIG_IN" "$CONFIG_OUT"
  echo "== fallback config (no RUM_D1 binding) -> $CONFIG_OUT"
  exit 0
}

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
  create_out="$($WRANGLER d1 create "$DB_NAME" 2>&1)" || fallback "wrangler d1 create：$create_out"
  echo "$create_out"
  DB_ID="$(echo "$create_out" | grep -oE '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' | head -1)"
  if [ -z "$DB_ID" ]; then
    DB_ID="$(list_ids || true)"
  fi
fi
if [ -z "$DB_ID" ]; then
  fallback "无法确定 $DB_NAME 的 database_id（d1 list/create 均不可用，token 可能缺 D1 权限）"
fi
echo "== D1 $DB_NAME id=$DB_ID"

# 生成注入 database_id 的部署配置（不改动仓库里的 wrangler.jsonc）
if ! node -e "
  const fs = require('fs');
  const src = fs.readFileSync('$CONFIG_IN', 'utf8');
  const stripped = src.replace(/\"d1_databases\"[^]*?\],\n/, '');
  const injected = stripped.replace(
    /(\"name\": \"surreal-ck-hono-edge\",)/,
    '\$1\n  \"d1_databases\": [\n    { \"binding\": \"RUM_D1\", \"database_name\": \"$DB_NAME\", \"database_id\": \"$DB_ID\" }\n  ],'
  );
  if (!injected.includes('$DB_ID')) { console.error('inject failed'); process.exit(1); }
  fs.writeFileSync('$CONFIG_OUT', injected);
"; then
  fallback "config inject 失败"
fi
echo "== config injected -> $CONFIG_OUT"

# 幂等应用 schema
schema_out="$($WRANGLER d1 execute "$DB_NAME" --remote --file cloudflare/rum-schema.sql --config "$CONFIG_OUT" --yes 2>&1)" || fallback "schema apply：$(echo "$schema_out" | tail -3)"
echo "$schema_out" | tail -2
echo "== schema applied"

# 增量列迁移（SQLite 无 ADD COLUMN IF NOT EXISTS）：缺列才 ALTER，duplicate 之外的真错误仍失败。
for pair in "rum_vital syn" "rum_error syn"; do
  tbl="${pair% *}"; col="${pair#* }"
  cols_json="$($WRANGLER d1 execute "$DB_NAME" --remote --config "$CONFIG_OUT" --yes --json     --command "PRAGMA table_info($tbl)" 2>/dev/null)" || fallback "pragma $tbl 查询失败"
  if ! echo "$cols_json" | node -e "
    const rows = JSON.parse(require('fs').readFileSync(0,'utf8'));
    const list = Array.isArray(rows) ? rows.flatMap(r => r.results ?? []) : [];
    process.exit(list.some(c => c.name === '$col') ? 0 : 1);
  "; then
    alter_out="$($WRANGLER d1 execute "$DB_NAME" --remote --config "$CONFIG_OUT" --yes       --command "ALTER TABLE $tbl ADD COLUMN $col INTEGER NOT NULL DEFAULT 0" 2>&1)" || fallback "ALTER $tbl.$col：$(echo "$alter_out" | tail -2)"
    echo "== migrated $tbl.$col"
  fi
done
echo "== RUM D1 bootstrap ok"
exit 0
