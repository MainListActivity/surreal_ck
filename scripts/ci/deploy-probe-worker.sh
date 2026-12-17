#!/usr/bin/env bash
# 部署生产外部拨测 worker（sck-production-probe）。
# 幂等：KV namespace 按标题查找、缺失才创建；claims 模板 sha256 从仓库文件实时计算注入。
# 前置：CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID 已在环境（与站点部署同一凭证）。
# 告警出口凭证（OPS_ALERT_COMPANY_URL/KEY）不进 CI——由人工一次性 wrangler secret put 配置，
# 见 docs/runbooks/production-release.md 拨测章节。
set -euo pipefail

cd "$(dirname "$0")/../.."

echo "== 解析 D1 数据库 sck-rum 的 database_id"
DB_ID="$(pnpm dlx wrangler@4.135.0 d1 list --json 2>/dev/null | node -e "
  let data = '';
  process.stdin.on('data', (c) => data += c).on('end', () => {
    try {
      const rows = JSON.parse(data);
      for (const row of rows) if (row.name === 'sck-rum') console.log(row.uuid);
    } catch { /* ignore */ }
  });
" || true)"
if [ -z "${DB_ID}" ]; then
  echo "::error::无法解析 sck-rum 的 database_id——RUM D1 由站点发布链 ensure-rum-d1.sh 自举，请先完成一次 Deploy production"
  exit 1
fi
echo "D1 sck-rum id=${DB_ID}"

echo "== 应用拨测 schema（幂等）"
tmpconfig_probe="$(mktemp)"
cat > "${tmpconfig_probe}" <<EOC
{
  "name": "sck-production-probe",
  "d1_databases": [
    { "binding": "PROBE_D1", "database_name": "sck-rum", "database_id": "${DB_ID}" }
  ]
}
EOC
pnpm dlx wrangler@4.135.0 d1 execute sck-rum --remote --file cloudflare/probe-schema.sql --config "${tmpconfig_probe}" --yes 2>&1 | tail -2
rm -f "${tmpconfig_probe}"

echo "== 计算 claims 模板 sha256 并渲染配置"
sha_roster=$(sha256sum web/public/claims-reconciliation/creditor-roster.xlsx | cut -d' ' -f1)
sha_ledger=$(sha256sum web/public/claims-reconciliation/enterprise-ledger.xlsx | cut -d' ' -f1)
workers_warning_ratio=${WORKERS_BUDGET_WARNING_RATIO:-0.5}
workers_critical_ratio=${WORKERS_BUDGET_CRITICAL_RATIO:-0.85}
ratio_re='^(0(\.[0-9]+)?|1(\.0+)?)$'
if ! [[ "${workers_warning_ratio}" =~ ${ratio_re} && "${workers_critical_ratio}" =~ ${ratio_re} ]]; then
  echo "::error::Workers 预算阈值必须是 0..1 的小数（例如 0.5/0.85；演练可用 0.01/0.02）"
  exit 1
fi
if ! awk -v w="${workers_warning_ratio}" -v c="${workers_critical_ratio}" 'BEGIN { exit !(w < c) }'; then
  echo "::error::Workers 预算 warning 阈值必须小于 critical 阈值"
  exit 1
fi
config="wrangler.probe.generated.jsonc"
trap 'rm -f "${config}"' EXIT
sed -e "s/__D1_DATABASE_ID__/${DB_ID}/" \
    -e "s/__CF_ACCOUNT_ID__/${CLOUDFLARE_ACCOUNT_ID}/" \
    -e "s/__SHA256_CREDITOR_ROSTER__/${sha_roster}/" \
    -e "s/__SHA256_ENTERPRISE_LEDGER__/${sha_ledger}/" \
    -e "s/__WORKERS_BUDGET_WARNING_RATIO__/${workers_warning_ratio}/" \
    -e "s/__WORKERS_BUDGET_CRITICAL_RATIO__/${workers_critical_ratio}/" \
    cloudflare/wrangler.probe.template.jsonc > "${config}"

echo "== wrangler deploy"
pnpm dlx wrangler@4.135.0 deploy --config "${config}"

echo "== 只读验收：secret 名称存在性与 probe_state.workersBudget"
# 只输出布尔存在性，不输出 secret 值；workers.dev 关闭。登录历史只读最近 30 分钟采样数，不写 Ray 或逐条数据。
secrets_file="$(mktemp)"
state_file="$(mktemp)"
trap 'rm -f "${config}" "${secrets_file}" "${state_file}"' EXIT
pnpm dlx wrangler@4.135.0 secret list --config "${config}" --format json > "${secrets_file}"
node - "${secrets_file}" <<'NODE'
const fs = require("node:fs");
const rows = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const names = new Set((Array.isArray(rows) ? rows : []).map((row) => row?.name).filter(Boolean));
for (const name of ["CF_ANALYTICS_TOKEN", "OPS_ALERT_COMPANY_URL", "OPS_ALERT_COMPANY_KEY"]) {
  console.log(`probe_secret name=${name} present=${names.has(name)}`);
}
NODE

tmpconfig_readback="$(mktemp)"
cat > "${tmpconfig_readback}" <<EOC
{
  "name": "sck-production-probe",
  "d1_databases": [
    { "binding": "PROBE_D1", "database_name": "sck-rum", "database_id": "${DB_ID}" }
  ]
}
EOC
pnpm dlx wrangler@4.135.0 d1 execute sck-rum --remote --config "${tmpconfig_readback}" --yes --json \
  --command "SELECT json, (SELECT COUNT(*) FROM probe_login_checks WHERE ts > 1000 * unixepoch('now', '-30 minutes')) AS recent_login_samples FROM probe_state WHERE id = 1" > "${state_file}"
rm -f "${tmpconfig_readback}"
node - "${state_file}" <<'NODE'
const fs = require("node:fs");
const rows = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const text = rows?.[0]?.results?.[0]?.json;
if (typeof text !== "string") {
  console.log("probe_state_readback status=missing");
  process.exit(0);
}
const state = JSON.parse(text);
console.log("probe_state_readback status=success");
console.log(`probe_login_recent_samples=${Number(rows[0].results[0].recent_login_samples)}`);
console.log(`probe_state_workers_budget=${JSON.stringify(state.workersBudget ?? null)}`);
console.log(`probe_state_kv_budget_ok=${state.kvBudget?.ok ?? null} d1_budget_ok=${state.d1Budget?.ok ?? null}`);
NODE
