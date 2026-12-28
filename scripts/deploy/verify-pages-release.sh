#!/usr/bin/env bash
# Pages 上传成功后，正式域名可能仍服务上一版。同 SHA 重发也必须核对构建编号。
set -euo pipefail
: "${RELEASE_SHA:?}" "${EXPECTED_DEPLOYMENT_ID:?}"
# The protected release workflows always supply the certified target's
# declaration. The exact historical target has no field in its artifact.
minimum=${EXPECTED_WEB_SCHEMA_MINIMUM:-}
if [[ -n "$minimum" ]] && { [[ ! "$minimum" =~ ^[1-9][0-9]{1,15}$ ]] || (( minimum < 118 )); }; then
  echo "::error::expected web schema minimum is invalid"
  exit 1
fi
url=https://l.maplayer.top/runtime-version.json
for attempt in {1..30}; do
  if curl --fail --silent --show-error --max-time 10 --max-filesize 4096 \
    -H 'Cache-Control: no-cache' "$url?t=$(date +%s)" \
    | jq -es --arg sha "$RELEASE_SHA" --arg dep "$EXPECTED_DEPLOYMENT_ID" --arg minimum "$minimum" \
      'length == 1 and .[0].sha == $sha and .[0].deploymentId == $dep
       and (if $minimum == "" then true
            elif $minimum == "118" then (.[0] | has("minimumWorkspaceSchemaVersion") | not)
            else .[0].minimumWorkspaceSchemaVersion == ($minimum | tonumber) end)' >/dev/null; then
    echo "Verified $url at $RELEASE_SHA ($EXPECTED_DEPLOYMENT_ID), attempt $attempt"
    exit 0
  fi
  echo "Pages release not confirmed ($attempt/30)"
  if (( attempt < 30 )); then sleep 10; fi
done
echo "::error::$url did not confirm $RELEASE_SHA ($EXPECTED_DEPLOYMENT_ID)"
exit 1
