#!/usr/bin/env bash
# 部署生产外部拨测 worker（sck-production-probe）。
# 幂等：KV namespace 按标题查找、缺失才创建；claims 模板 sha256 从仓库文件实时计算注入。
# 前置：CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID 已在环境（与站点部署同一凭证）。
# 告警出口凭证（OPS_ALERT_COMPANY_URL/KEY）不进 CI——由人工一次性 wrangler secret put 配置，
# 见 docs/runbooks/production-release.md 拨测章节。
set -euo pipefail

cd "$(dirname "$0")/../.."

TITLE="sck-probe-state"
API="https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/storage/kv/namespaces"

echo "== 确保 KV namespace ${TITLE} 存在"
existing=$(curl -sfS -H "Authorization: Bearer ${CLOUDFLARE_API_TOKEN}" \
  "${API}?per_page=100" | python3 -c "
import json, sys
payload = json.load(sys.stdin)
if not payload.get('success'):
    raise SystemExit('CF API 列出 KV namespaces 失败')
for item in payload.get('result') or []:
    if item.get('title') == '${TITLE}':
        print(item['id'])
" || true)

if [ -n "${existing}" ]; then
  kv_id="${existing}"
  echo "KV namespace 已存在：${kv_id}"
else
  kv_id=$(curl -sfS -X POST -H "Authorization: Bearer ${CLOUDFLARE_API_TOKEN}" \
    -H "Content-Type: application/json" \
    -d "{\"title\": \"${TITLE}\"}" "${API}" | python3 -c "
import json, sys
payload = json.load(sys.stdin)
if not payload.get('success'):
    raise SystemExit('CF API 创建 KV namespace 失败：' + json.dumps(payload.get('errors')))
print(payload['result']['id'])
")
  echo "KV namespace 已创建：${kv_id}"
fi

echo "== 计算 claims 模板 sha256 并渲染配置"
sha_roster=$(sha256sum web/public/claims-reconciliation/creditor-roster.xlsx | cut -d' ' -f1)
sha_ledger=$(sha256sum web/public/claims-reconciliation/enterprise-ledger.xlsx | cut -d' ' -f1)
config="wrangler.probe.generated.jsonc"
trap 'rm -f "${config}"' EXIT
sed -e "s/__KV_NAMESPACE_ID__/${kv_id}/" \
    -e "s/__SHA256_CREDITOR_ROSTER__/${sha_roster}/" \
    -e "s/__SHA256_ENTERPRISE_LEDGER__/${sha_ledger}/" \
    cloudflare/wrangler.probe.template.jsonc > "${config}"

echo "== wrangler deploy"
pnpm dlx wrangler@4.135.0 deploy --config "${config}"
