#!/usr/bin/env bash
# 补发覆盖判定核心（纯评估，无网络）：给定某次 deploy-production 运行的作业清单
# 与发布回执，判定它是否覆盖目标 sha。契约：
#   usage: evaluate-run.sh <jobs.json> <receipt.json> <run_id> <gate_sha> <gate_at>
#   退出码：0=覆盖成立；1=不成立；2=输入无效（回执与本 run 不绑定、sha 非 40 位等）
# 判定要点（dot 复核）：
#   - Hono 激活只认精确的 "Hono origin / Hono origin (systemd)" 作业——前缀匹配会
#     把 verify 预检子作业算进去使计数失真；预检成功而激活未成功必须拒绝。
#   - 覆盖时间用回执 completed_at（不用外层 run 创建时间）；回执 run 必须等于本 run；
#     sha 必须是完整 40 位提交哈希。
set -euo pipefail

jobs_json="$1" receipt_json="$2" run_id="$3" gate_sha="$4" gate_at="$5"

origin_ok="$(jq -r '[.jobs[] | select(.name == "Hono origin / Hono origin (systemd)" and .conclusion == "success")] | length' "$jobs_json")"
cf_ok="$(jq -r '[.jobs[] | select(.name == "Cloudflare production" and .conclusion == "success")] | length' "$jobs_json")"
[ "$origin_ok" -ge 1 ] && [ "$cf_ok" = "1" ] || exit 1

receipt_run="$(jq -r '.run // empty' "$receipt_json")"
deployed_sha="$(jq -r '.sha // empty' "$receipt_json")"
completed_at="$(jq -r '.completed_at // empty' "$receipt_json")"
[ "$receipt_run" = "$run_id" ] || exit 2
[[ "$deployed_sha" =~ ^[0-9a-f]{40}$ ]] || exit 2
[[ "$completed_at" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T ]] || exit 2
[[ "$completed_at" > "$gate_at" ]] || exit 1

echo "$deployed_sha"
exit 0
