#!/usr/bin/env bash
# 只读：即使同名 PR check 是绿的，也必须等同仓 main push 的精确 Quality gate。
set -euo pipefail
repo=${GITHUB_REPOSITORY:?}
original=${GITHUB_SHA:?}
[[ "$repo" == MainListActivity/surreal_ck && "$GITHUB_REF" == refs/heads/main && "$GITHUB_EVENT_NAME" == push ]]
[[ "$original" =~ ^[0-9a-f]{40}$ ]]
head() { gh api "repos/$repo/branches/main" --jq .commit.sha; }
# 包含整个公告目录、上传脚本和流水线；绝不将旧的公告覆盖到新的 main。
# 一次根树读取取得 status 目录，与另两个受信文件的 blob SHA 一起比较。
inputs() {
  local rev="$1" tree workflow wrapper
  tree=$(gh api "repos/$repo/contents?ref=$rev" --jq '.[] | select(.name == "status" and .type == "dir") | .sha')
  workflow=$(gh api "repos/$repo/contents/.github/workflows/deploy-status-pages.yml?ref=$rev" --jq '.sha')
  wrapper=$(gh api "repos/$repo/contents/scripts/ci/wrangler-production.sh?ref=$rev" --jq '.sha')
  [[ "$tree" =~ ^[0-9a-f]{40}$ && "$workflow" =~ ^[0-9a-f]{40}$ && "$wrapper" =~ ^[0-9a-f]{40}$ ]] || return 1
  printf '%s:%s:%s\n' "$tree" "$workflow" "$wrapper"
}
case "${1:-}" in
  confirm)
    [[ "${CERTIFIED_SHA:?}" =~ ^[0-9a-f]{40}$ ]]
    latest=$(head)
    [[ "$latest" =~ ^[0-9a-f]{40}$ ]]
    ok=false
    if [[ "$CERTIFIED_SHA" == "$latest" ]]; then ok=true
    else
      certified_inputs=$(inputs "$CERTIFIED_SHA")
      latest_inputs=$(inputs "$latest")
      [[ "$certified_inputs" != "$latest_inputs" ]] || ok=true
    fi
    echo "current=$ok" >> "$GITHUB_OUTPUT"
    echo "status_pages_current=$ok"
    ;;
  wait)
    last="" original_inputs=""
    for (( i=0; i<120; i++ )); do
      latest=$(head)
      [[ "$latest" =~ ^[0-9a-f]{40}$ ]]
      if [[ "$latest" != "$original" && "$latest" != "$last" ]]; then
        if [[ -z "$original_inputs" ]]; then original_inputs=$(inputs "$original"); fi
        latest_inputs=$(inputs "$latest")
        if [[ "$original_inputs" != "$latest_inputs" ]]; then
          echo "status_pages_plan=superseded"; exit 0
        fi
      fi
      last=$latest
      # 后续无关合并可能取消旧 main 门禁。仅当发布输入不变且新 SHA 自身过门禁时接棒。
      state=$(gh api "repos/$repo/actions/workflows/quality-gate.yml/runs?branch=main&event=push&head_sha=$latest&per_page=1" |
        jq -er --arg sha "$latest" --arg repo "$repo" '
          .workflow_runs[0] | if . == null then "waiting" elif
            .head_sha != $sha or .head_repository.full_name != $repo or
            .event != "push" or .head_branch != "main" or .path != ".github/workflows/quality-gate.yml"
            then "untrusted" elif .status != "completed" then "waiting" else .conclusion end')
      case "$state" in
        success) echo "sha=$latest" >> "$GITHUB_OUTPUT"; echo "status_pages_gate=passed sha=$latest"; exit 0 ;;
        waiting|cancelled) sleep 15 ;;
        *) echo "::error::status_pages_gate=not_passed"; exit 1 ;;
      esac
    done
    echo "::error::status_pages_gate=timeout"; exit 1
    ;;
  *) exit 2 ;;
esac
