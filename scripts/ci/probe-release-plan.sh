#!/usr/bin/env bash
# Read-only selection after Release admission; never moves to another commit.
set -euo pipefail

repo=${GITHUB_REPOSITORY:?}
sha=${RELEASE_SHA:?}
out=${GITHUB_OUTPUT:?}
receipt="production-probe-release"
[[ "$sha" =~ ^[0-9a-f]{40}$ ]]
head="$(gh api "repos/$repo/branches/main" --jq .commit.sha)"
[[ "$head" =~ ^[0-9a-f]{40}$ ]]
if [[ "$head" != "$sha" ]]; then
  echo "probe_plan=superseded"
  exit 0
fi

# These are all the repository inputs read by deploy-probe-worker.sh.
inputs=(
  .github/workflows/deploy-probe-worker.yml
  cloudflare/probe-worker.ts
  cloudflare/probe-schema.sql
  cloudflare/wrangler.probe.template.jsonc
  scripts/ci/deploy-probe-worker.sh
  scripts/ci/probe-release-plan.sh
  web/public/claims-reconciliation/creditor-roster.xlsx
  web/public/claims-reconciliation/enterprise-ledger.xlsx
)
fingerprint="$(git ls-tree -r --full-tree "$sha" -- "${inputs[@]}" | sha256sum | cut -d' ' -f1)"
[[ "$fingerprint" =~ ^[0-9a-f]{64}$ ]]

decision=deploy
if [[ "${GITHUB_EVENT_NAME:?}" != workflow_dispatch ]]; then
  # Repo-wide artifact listing can contain PR artifacts. Authenticate its producing run
  # before downloading anything; a similarly named artifact from an untrusted workflow is not a receipt.
  artifact_json="$(gh api "repos/$repo/actions/artifacts?name=$receipt&per_page=10")"
  count="$(jq -er '.total_count | select(type == "number" and . >= 0)' <<< "$artifact_json")"
  if (( count > 0 )); then
    run_ids="$(jq -r '.artifacts[] | select(.expired == false and .workflow_run.head_branch == "main") |
       .workflow_run.id | select(type == "number" and . > 0)' <<< "$artifact_json")"
    previous=""
    for run_id in $run_ids; do
      [[ "$run_id" =~ ^[0-9]+$ ]] || exit 1
      run="$(gh api "repos/$repo/actions/runs/$run_id")"
      if ! jq -e --arg repo "$repo" '
        .repository.full_name == $repo and .head_repository.full_name == $repo and .head_branch == "main" and
        .path == ".github/workflows/deploy-probe-worker.yml" and .status == "completed" and .conclusion == "success" and
        (.event == "workflow_run" or .event == "workflow_dispatch")' <<< "$run" >/dev/null; then
        continue
      fi
      tmp="$(mktemp -d)"
      trap 'rm -rf "$tmp"' EXIT
      gh run download "$run_id" --repo "$repo" --name "$receipt" --dir "$tmp" >/dev/null
      recorded_sha="$(jq -er '.sha | select(test("^[0-9a-f]{40}$"))' "$tmp/probe-release.json")"
      [[ "$(jq -er '.display_title' <<< "$run")" == "Deploy probe $recorded_sha" ]]
      previous="$(jq -er 'select((.sha | test("^[0-9a-f]{40}$")) and (.fingerprint | test("^[0-9a-f]{64}$"))) | .fingerprint' "$tmp/probe-release.json")"
      break
    done
    if [[ -z "$previous" ]]; then
      echo "::error::no trusted probe deployment receipt in the queried results"
      exit 1
    fi
    if [[ "$fingerprint" == "$previous" ]]; then decision=unchanged; fi
  fi
fi

echo "probe_plan=$decision sha=$sha"
if [[ "$decision" == deploy ]]; then
  printf 'deploy=true\nsha=%s\nfingerprint=%s\n' "$sha" "$fingerprint" >> "$out"
fi
