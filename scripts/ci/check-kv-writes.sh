#!/usr/bin/env bash
# KV 写入频率声明检查（D58 要求 3）：PR diff 在 worker 代码（cloudflare/、marketing/src/edge/）
# 新增 .put( 调用时，PR 描述必须声明写入频率（含「KV写入」字样）。
# 背景：KV 免费额度 1000 写/天，拨测 worker 曾以 2880 写/天单独打爆全账户额度、连累 IdP 会话。
# pull_request 以外事件无 diff 语义，跳过。
set -uo pipefail

if [ "${GITHUB_EVENT_NAME:-}" != "pull_request" ]; then
  echo "非 pull_request 事件，跳过 KV 写入声明检查"
  exit 0
fi

BASE_SHA="${PR_BASE_SHA:?missing PR_BASE_SHA}"
HEAD_SHA="${PR_HEAD_SHA:?missing PR_HEAD_SHA}"
git fetch --quiet --depth=1 origin "${BASE_SHA}" 2>/dev/null || git fetch --quiet origin "${BASE_SHA}" || true

added="$(git diff "${BASE_SHA}...${HEAD_SHA}" -- cloudflare/ marketing/src/edge/ 2>/dev/null | grep -E '^\+' | grep -vE '^\+\+\+' | grep -E '\.put\(' || true)"
if [ -z "${added}" ]; then
  echo "ok diff 未新增 KV put 调用"
  exit 0
fi
echo "检测到新增 .put( 调用："
echo "${added}" | head -5
if echo "${PR_BODY:-}" | grep -q "KV写入"; then
  echo "ok PR 描述已声明 KV 写入频率"
  exit 0
fi
echo "::error::PR 在 worker 代码新增 .put( 调用，但未在描述声明写入频率——请补一段「KV写入频率：每 X 一次 / 每天约 N 次」说明（KV 免费额度 1000 写/天，全账户共享，含 IdP 会话）"
exit 1
