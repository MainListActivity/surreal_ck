#!/usr/bin/env bash
# 依赖漏洞门禁：osv-scanner 扫 pnpm-lock.yaml，CVSS3.1 ≥7.0（high/critical）未豁免即失败。
# 豁免走 osv-scanner.toml 的 [[IgnoredVulns]]（id + effectiveUntil + reason，过期自动失效）。
# 扫描器版本与 sha256 固定，避免供应链漂移。
set -euo pipefail

VERSION="2.7.1"
SHA256_LINUX="fb7dab19a8bd9bbe5c3189f09d4b7ee1820c9553a23bac202648a56efd2f6ee8"
BIN="${RUNNER_TEMP:-/tmp}/osv-scanner-${VERSION}"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [ ! -x "${BIN}" ]; then
  "$here/retry-network-install.sh" osv-scanner 2 30 -- \
    curl -sfSL --proto '=https' --proto-redir '=https' --connect-timeout 10 --max-time 25 -o "${BIN}" \
    "https://github.com/google/osv-scanner/releases/download/v${VERSION}/osv-scanner_linux_amd64"
  echo "${SHA256_LINUX}  ${BIN}" | sha256sum -c - >/dev/null
  chmod +x "${BIN}"
fi
# Even an already installed copy must match the fixed binary digest.
echo "${SHA256_LINUX}  ${BIN}" | sha256sum -c - >/dev/null

cd "$(dirname "$0")/../.."
out="$(mktemp)"
trap 'rm -f "${out}"' EXIT
# osv-scanner 扫到漏洞退出码为 1，这里需要 json 交给 severity 过滤，故吞掉退出码。
"${BIN}" scan --lockfile=pnpm-lock.yaml --config=osv-scanner.toml --format=json > "${out}" 2>/dev/null || true
python3 scripts/ci/check-dependency-vulns.py "${out}"
