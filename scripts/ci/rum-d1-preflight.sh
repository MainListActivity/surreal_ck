#!/usr/bin/env bash
# RUM D1 合入前预检（非生产路径真实验证，裁决要求）：
#   1. 用 CI 同一 token 真实建库（幂等）+ 应用 schema
#   2. 以独立 canary worker 名真实 deploy（带 D1 绑定）——证明绑定类变更可上传
#   3. 向 canary /rum 真实 POST 一条测试 beacon，验证 204 + 行真实落库（端到端）
#   4. 清理测试行并删除 canary worker
# 任一步失败即非零退出，阻塞合入。不使用生产 worker 名、不碰生产路由。
set -euo pipefail

CANARY="sck-rum-canary"
DB_NAME="sck-rum"
WRANGLER="pnpm dlx wrangler@4.135.0"
TEST_PATH="/ci-preflight"

echo "== step 1: bootstrap D1（真实建库/校验）"
bash scripts/ci/ensure-rum-d1.sh
if ! grep -q '"database_id"' wrangler.deploy.jsonc; then
  echo "::error::bootstrap 未注入 database_id——自举走了降级路径，预检失败"
  exit 1
fi

echo "== step 2: 生成 canary 配置并真实 deploy"
node -e "
  const fs = require('fs');
  const src = fs.readFileSync('wrangler.deploy.jsonc', 'utf8');
  const out = src.replace(/\"name\": \"surreal-ck-hono-edge\"/, '\"name\": \"$CANARY\"');
  if (!out.includes('$CANARY')) { console.error('canary rename failed'); process.exit(1); }
  fs.writeFileSync('wrangler.canary.jsonc', out);
"
deploy_out="$($WRANGLER deploy --config wrangler.canary.jsonc 2>&1)" || {
  echo "::error::canary deploy 失败：$deploy_out"
  exit 1
}
echo "$deploy_out" | tail -5
canary_url="$(echo "$deploy_out" | grep -oE "https://$CANARY\.[a-z0-9-]+\.workers\.dev" | head -1)"
if [ -z "$canary_url" ]; then
  echo "::error::无法从 deploy 输出解析 canary workers.dev URL"
  exit 1
fi
echo "== canary live: $canary_url"

# 任何后续失败也要尽力清理 canary，不留残留 worker
cleanup_canary() {
  code="$(curl -s -o /dev/null -w '%{http_code}' -X DELETE \
    -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
    "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/workers/scripts/$CANARY" \
    --max-time 20 2>/dev/null || echo 000)"
  echo "trap cleanup: delete canary -> $code"
}
trap cleanup_canary EXIT

echo "== step 3: POST 测试 beacon 并验证落库"
http_code="$(curl -s -o /tmp/rum-preflight-resp.txt -w '%{http_code}' -X POST "$canary_url/rum" \
  -H 'content-type: text/plain' \
  --data '{"v":1,"p":"'$TEST_PATH'","l":"zh","t":"mobile","n":"4g","m":{"LCP":1234.5,"TTFB":210}}' \
  --max-time 20)"
echo "POST /rum -> $http_code"
if [ "$http_code" != "204" ]; then
  echo "::error::canary /rum 状态码 $http_code ≠ 204：$(cat /tmp/rum-preflight-resp.txt)"
  exit 1
fi

# D1 写入为最终一致，轮询最多 ~20s
found=0
for i in 1 2 3 4; do
  sleep 5
  query_out="$($WRANGLER d1 execute "$DB_NAME" --remote --config wrangler.canary.jsonc \
    --command "SELECT COUNT(*) AS n FROM rum_vital WHERE path='$TEST_PATH'" --json 2>/dev/null)" || true
  n="$(echo "$query_out" | node -e "
    let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{
      try {
        const rows = JSON.parse(d);
        const arr = Array.isArray(rows) ? rows : [rows];
        for (const r of arr) for (const res of (r.results||[])) console.log(res.n ?? 0);
      } catch {}
    });" | head -1)"
  echo "poll $i: rows with path=$TEST_PATH -> ${n:-0}"
  if [ "${n:-0}" -ge 1 ] 2>/dev/null; then found=1; break; fi
done
if [ "$found" != "1" ]; then
  echo "::error::测试 beacon 未在 D1 落库——端到端链路未证成"
  exit 1
fi
echo "== 端到端落库验证通过"

echo "== step 4: 清理测试行 + 删除 canary"
$WRANGLER d1 execute "$DB_NAME" --remote --config wrangler.canary.jsonc \
  --command "DELETE FROM rum_vital WHERE path='$TEST_PATH'" --yes >/dev/null 2>&1 || echo "::warning::测试行清理失败（残留 path=$TEST_PATH，不影响生产数据口径可忽略）"
del_code="$(curl -s -o /dev/null -w '%{http_code}' -X DELETE \
  -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
  "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/workers/scripts/$CANARY" \
  --max-time 20)"
echo "delete canary -> $del_code"
if [ "$del_code" != "200" ]; then
  echo "::warning::canary 删除返回 $del_code——需人工确认无残留 worker $CANARY"
fi
rm -f wrangler.canary.jsonc wrangler.deploy.jsonc
echo "== preflight PASS：D1 建库/绑定上传/端到端落库全部实证"
