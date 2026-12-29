#!/usr/bin/env bash
# Fixed actionlint version and digests are from the official v1.7.12 Linux/amd64 release.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
tmp="$(mktemp -d "${RUNNER_TEMP:-/tmp}/actionlint-1.7.12.XXXXXX")"
trap 'rm -rf -- "$tmp"' EXIT
archive="$tmp/actionlint.tgz"
scripts/ci/retry-network-install.sh actionlint 2 30 -- \
  curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --connect-timeout 10 --max-time 25 \
  -o "$archive" 'https://github.com/rhysd/actionlint/releases/download/v1.7.12/actionlint_1.7.12_linux_amd64.tar.gz'
printf '%s  %s\n' '8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8' "$archive" | sha256sum -c -
tar -xzf "$archive" -C "$tmp" actionlint
bin="$tmp/actionlint"
printf '%s  %s\n' 'c872d6db8c6bf83a8eaa704fc93999f027d55dffbc63b8a6abdccb47df5f4cd4' "$bin" | sha256sum -c -
test "$("$bin" -version | head -n 1)" = "1.7.12"
ACTIONLINT_BINARY="$bin" bun test scripts/ci/lint-github-actions.test.mjs
bun scripts/ci/lint-github-actions.mjs "$bin"
