#!/usr/bin/env bash
# Pages 上传成功后，正式域名可能仍服务上一版。同 SHA 重发也必须核对构建编号。
set -euo pipefail
: "${RELEASE_SHA:?}" "${EXPECTED_DEPLOYMENT_ID:?}"
url=https://l.maplayer.top/runtime-version.json
for attempt in {1..30}; do
  if curl --fail --silent --show-error --max-time 10 --max-filesize 4096 \
    -H 'Cache-Control: no-cache' "$url?t=$(date +%s)" \
    | jq -es --arg sha "$RELEASE_SHA" --arg dep "$EXPECTED_DEPLOYMENT_ID" \
      'length == 1 and .[0].sha == $sha and .[0].deploymentId == $dep' >/dev/null; then
    echo "Verified $url at $RELEASE_SHA ($EXPECTED_DEPLOYMENT_ID), attempt $attempt"
    exit 0
  fi
  echo "Pages release not confirmed ($attempt/30)"
  if (( attempt < 30 )); then sleep 10; fi
done
echo "::error::$url did not confirm $RELEASE_SHA ($EXPECTED_DEPLOYMENT_ID)"
exit 1
