#!/usr/bin/env bash
# Cloudflare 绑定类变更的合入前实证（固定审查版）。
#
# 威胁模型与边界（裁决要求）：
#   - 本脚本本身必须经 main 审查合入后才可执行；workflow 只 checkout main。
#   - 候选分支内容一律只作「数据」：wrangler.jsonc 经 API 读取原文、JSON 解析、
#     白名单校验。绝不 checkout 候选分支、绝不执行其脚本/package script/wrangler 插件、
#     绝不安装其依赖——runner 内不存在任何候选代码的执行路径。
#   - canary worker 源码为本脚本内嵌的固定字符串（随 main 审查），与候选分支无关。
#   - 验证目标：CF token 的 D1 建库/schema/绑定上传能力与候选配置的绑定白名单合规，
#     而非候选的业务逻辑（业务验证走 quality gate 与发布后生产验证）。
set -euo pipefail

DB_NAME="sck-rum"
CANARY="sck-rum-canary"
WRANGLER="pnpm dlx wrangler@4.135.0"
TEST_PATH="/ci-preflight"
CANDIDATE_REF="${1:-}"

echo "== step 1: 候选 wrangler 配置数据校验（不执行其任何代码）"
if [ -n "$CANDIDATE_REF" ]; then
  node scripts/ci/manual-report-input.mjs preflight "$CANDIDATE_REF"
  encoded="$(node -e 'process.stdout.write(encodeURIComponent(process.argv[1]))' "$CANDIDATE_REF")"
  candidate_sha="$(gh api "repos/$GITHUB_REPOSITORY/commits/$encoded" --jq '.sha' 2>/dev/null)" || { echo "::error::candidate_resolution_failed"; exit 1; }
  [[ "$candidate_sha" =~ ^[0-9a-f]{40}$ ]] || { echo "::error::invalid_candidate_sha"; exit 1; }
  gh api "repos/$GITHUB_REPOSITORY/contents/wrangler.jsonc?ref=$candidate_sha" --jq '.content' 2>/dev/null | base64 -d > /tmp/candidate-wrangler.jsonc || {
    echo "::error::无法读取候选 ref $CANDIDATE_REF 的 wrangler.jsonc"
    exit 1
  }
  node -e "
    const fs = require('fs');
    let src = fs.readFileSync('/tmp/candidate-wrangler.jsonc', 'utf8');
    // jsonc 容错：去注释后解析（仅作数据校验，eval 任何形式的执行都不存在）
    src = src.replace(/\/\*[^]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    let cfg;
    try { cfg = JSON.parse(src); } catch (e) {
      console.error('::error::候选 wrangler.jsonc 不是可解析的 JSON(C)：' + e.message);
      process.exit(1);
    }
    const ALLOWED_KEYS = new Set([
      '\$schema', 'name', 'main', 'compatibility_date', 'compatibility_flags',
      'workers_dev', 'vars', 'ratelimits', 'triggers', 'observability',
      'd1_databases', 'placement', 'keep_vars',
    ]);
    const bad = Object.keys(cfg).filter((k) => !ALLOWED_KEYS.has(k));
    if (bad.length) {
      console.error('::error::候选配置含白名单外键：' + bad.join(',') + '——新增绑定/路由类能力须先扩展本校验并单独评审');
      process.exit(1);
    }
    for (const [k, v] of Object.entries(cfg.vars || {})) {
      if (typeof v !== 'string' || /SECRET|TOKEN|KEY|PASS/i.test(k)) {
        console.error('::error::vars.' + k + ' 形态可疑（应只含非敏感字面量）');
        process.exit(1);
      }
    }
    const allowedNamespaces = new Set(['27904', '27905']);
    for (const r of cfg.ratelimits || []) {
      if (!allowedNamespaces.has(String(r.namespace_id))) {
        console.error('::error::ratelimit namespace ' + r.namespace_id + ' 不在既有清单');
        process.exit(1);
      }
    }
    for (const d of cfg.d1_databases || []) {
      if (d.binding !== 'RUM_D1' || d.database_name !== '$DB_NAME') {
        console.error('::error::d1 绑定 ' + JSON.stringify(d) + ' 不在白名单（仅允许 RUM_D1->$DB_NAME）');
        process.exit(1);
      }
    }
    console.log('候选配置白名单校验通过（keys: ' + Object.keys(cfg).join(',') + '）');
  "
else
  echo "未指定候选 ref——跳过数据校验，仅做 CF 能力实证"
fi

echo "== step 2: D1 建库/schema（幂等，真实操作）"
list_ids() {
  $WRANGLER d1 list --json 2>/dev/null | node -e "
    let data = '';
    process.stdin.on('data', (c) => data += c).on('end', () => {
      try {
        for (const row of JSON.parse(data)) if (row.name === '$DB_NAME') console.log(row.uuid);
      } catch { /* ignore */ }
    });
  "
}
DB_ID="$(list_ids || true)"
if [ -z "$DB_ID" ]; then
  echo "creating D1 database $DB_NAME"
  create_out="$($WRANGLER d1 create "$DB_NAME" 2>&1)" || {
    echo "::error::wrangler d1 create 失败（token 权限阻塞项）：$create_out"
    exit 1
  }
  DB_ID="$(echo "$create_out" | grep -oE '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' | head -1)"
  [ -n "$DB_ID" ] || DB_ID="$(list_ids || true)"
fi
[ -n "$DB_ID" ] || { echo "::error::无法确定 $DB_NAME 的 database_id"; exit 1; }
echo "D1 $DB_NAME id=$DB_ID"

# schema 固定内嵌（与 cloudflare/rum-schema.sql 同构；canary 验证不依赖候选分支文件）
cat > /tmp/preflight-schema.sql <<'SQL'
CREATE TABLE IF NOT EXISTS rum_vital (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  metric TEXT NOT NULL,
  value REAL NOT NULL,
  path TEXT NOT NULL,
  lang TEXT NOT NULL,
  device TEXT NOT NULL,
  network TEXT NOT NULL,
  country TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rum_vital_ts ON rum_vital(ts);
CREATE INDEX IF NOT EXISTS idx_rum_vital_query ON rum_vital(metric, path, device, ts);
SQL
cat > /tmp/preflight-canary.jsonc <<EOF
{
  "name": "$CANARY",
  "main": "/tmp/preflight-canary-worker.js",
  "compatibility_date": "2025-01-01",
  "workers_dev": true,
  "d1_databases": [
    { "binding": "RUM_D1", "database_name": "$DB_NAME", "database_id": "$DB_ID" }
  ]
}
EOF
$WRANGLER d1 execute "$DB_NAME" --remote --file /tmp/preflight-schema.sql --config /tmp/preflight-canary.jsonc --yes 2>&1 | tail -1

echo "== step 3: 固定 canary worker 真实 deploy（源码为本脚本内嵌审查版本）"
cat > /tmp/preflight-canary-worker.js <<'JS'
// 固定 canary：仅验证 D1 绑定可写——与任何候选分支代码无关。
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/rum-write-test" && request.method === "POST") {
      try {
        await env.RUM_D1.prepare(
          "INSERT INTO rum_vital (ts, metric, value, path, lang, device, network, country) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        ).bind(Date.now(), "LCP", 1, "/ci-preflight", "zz", "mobile", "4g", "ZZ").run();
        return new Response("ok");
      } catch (e) {
        return new Response("write-failed: " + String(e).slice(0, 200), { status: 500 });
      }
    }
    return new Response("canary");
  },
};
JS
deploy_out="$($WRANGLER deploy --config /tmp/preflight-canary.jsonc 2>&1)" || {
  echo "::error::canary deploy 失败：$deploy_out"
  exit 1
}
echo "$deploy_out" | tail -3
canary_url="$(echo "$deploy_out" | grep -oE "https://$CANARY\.[a-z0-9-]+\.workers\.dev" | head -1)"
[ -n "$canary_url" ] || { echo "::error::无法解析 canary workers.dev URL"; exit 1; }
echo "canary live: $canary_url"

cleanup() {
  echo "== cleanup: 测试行 + canary worker"
  $WRANGLER d1 execute "$DB_NAME" --remote --config /tmp/preflight-canary.jsonc \
    --command "DELETE FROM rum_vital WHERE path='$TEST_PATH'" --yes >/dev/null 2>&1 || echo "::warning::测试行清理失败"
  code="$(curl -s -o /dev/null -w '%{http_code}' -X DELETE \
    -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
    "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/workers/scripts/$CANARY" \
    --max-time 20 2>/dev/null || echo 000)"
  echo "delete canary -> $code"
  [ "$code" = "200" ] || echo "::warning::canary 删除返回 $code——需人工确认无残留"
}
trap cleanup EXIT

echo "== step 4: 端到端写入实证"
# workers.dev 路由部署后需数秒传播——首轮 1042 系传播延迟实证，轮询等待
write_out=""
for i in 1 2 3 4 5 6; do
  sleep 5
  write_out="$(curl -s -X POST "$canary_url/rum-write-test" --max-time 20)"
  echo "write-test attempt $i -> $write_out"
  [ "$write_out" = "ok" ] && break
done
[ "$write_out" = "ok" ] || { echo "::error::canary D1 写入失败：$write_out"; exit 1; }

found=0
for i in 1 2 3 4; do
  sleep 4
  query_out="$($WRANGLER d1 execute "$DB_NAME" --remote --config /tmp/preflight-canary.jsonc \
    --command "SELECT COUNT(*) AS n FROM rum_vital WHERE path='$TEST_PATH'" --json 2>/dev/null)" || true
  n="$(echo "$query_out" | node -e "
    let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{
      try {
        const rows = JSON.parse(d);
        const arr = Array.isArray(rows) ? rows : [rows];
        for (const r of arr) for (const res of (r.results||[])) console.log(res.n ?? 0);
      } catch {}
    });" | head -1)"
  echo "poll $i: rows=${n:-0}"
  if [ "${n:-0}" -ge 1 ] 2>/dev/null; then found=1; break; fi
done
[ "$found" = "1" ] || { echo "::error::写入行未在 D1 读到——端到端未证成"; exit 1; }
echo "== preflight PASS：D1 建库/schema/绑定上传/端到端写入全部实证"
