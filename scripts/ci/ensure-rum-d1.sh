#!/usr/bin/env bash
# 发布链自举：幂等确保 RUM 的 D1 数据库存在并注入 database_id，再应用 schema。
# 用 CI 已有 CLOUDFLARE_API_TOKEN/CLOUDFLARE_ACCOUNT_ID，无需任何人工 dashboard 操作。
#
# 非阻塞设计（裁决要求）：自举任何一步失败都不得阻塞整条发布——
# 回退为无 RUM_D1 绑定的配置继续部署，/rum 端点降级为 204 丢弃，
# 应用与 origin 照常发布；以 ::warning:: 注解形式发出明确告警。
# 注意：不用 set -e（函数经 if 调用时 -e 静默失效），每个关键步骤显式检查。
set -uo pipefail
umask 077

DB_NAME="sck-rum"
WRANGLER="pnpm dlx wrangler@4.135.0"
CONFIG_IN="wrangler.jsonc"
CONFIG_OUT="wrangler.deploy.jsonc"

fallback() {
  echo "::warning::RUM D1 自举失败（$1）——本次部署不带 RUM_D1 绑定，/rum 端点降级为 204 丢弃；应用与 origin 发布不受影响。请检查 CF token 的 D1 权限。"
  cp "$CONFIG_IN" "$CONFIG_OUT" || exit 1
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
  echo "stage=rum_d1_create status=started"
  create_out="$($WRANGLER d1 create "$DB_NAME" 2>&1)" || fallback "create_failed"
  DB_ID="$(echo "$create_out" | grep -oE '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' | head -1)"
  if [ -z "$DB_ID" ]; then
    DB_ID="$(list_ids || true)"
  fi
fi
if ! [[ "$DB_ID" =~ ^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$ ]]; then
  fallback "database_id_invalid"
fi
echo "stage=rum_d1_discovery status=ok"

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
$WRANGLER d1 execute "$DB_NAME" --remote --file cloudflare/rum-schema.sql --config "$CONFIG_OUT" --yes >/dev/null 2>&1 || fallback "schema_apply_failed"
echo "== schema applied"

# 增量列迁移（SQLite 无 ADD COLUMN IF NOT EXISTS）：缺列才 ALTER，duplicate 之外的真错误仍失败。
for pair in "rum_vital syn" "rum_error syn" "rum_vital release"; do
  tbl="${pair% *}"; col="${pair#* }"
  cols_json="$($WRANGLER d1 execute "$DB_NAME" --remote --config "$CONFIG_OUT" --yes --json     --command "PRAGMA table_info($tbl)" 2>/dev/null)" || fallback "pragma $tbl 查询失败"
  has_col="$(printf '%s' "$cols_json" | node -e "
    const rows = JSON.parse(require('fs').readFileSync(0, 'utf8'));
    if (!Array.isArray(rows) || rows.length !== 1 ||
        rows[0].success !== true || !Array.isArray(rows[0].results) ||
        rows[0].results.length === 0 || rows[0].results.some(c => typeof c?.name !== 'string')) process.exit(2);
    process.stdout.write(rows[0].results.some(c => c.name === '$col') ? 'yes' : 'no');
  " 2>/dev/null)" || fallback "schema_inspection_failed"
  if [ "$has_col" = no ]; then
    definition="INTEGER NOT NULL DEFAULT 0"
    if [[ "$col" == release ]]; then definition=TEXT; fi
    $WRANGLER d1 execute "$DB_NAME" --remote --config "$CONFIG_OUT" --yes --command "ALTER TABLE $tbl ADD COLUMN $col $definition" >/dev/null 2>&1 || fallback "schema_alter_failed"
    echo "== migrated $tbl.$col"
  fi
done
echo "== RUM D1 bootstrap ok"
exit 0
