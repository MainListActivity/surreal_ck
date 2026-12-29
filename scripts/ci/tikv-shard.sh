#!/usr/bin/env bash
# 在没有预装 PD/TiKV 的单测分片里准备二进制，再用 tikv-drain-fixture.sh 执行给定命令。
# 版本与 sha256 必须和 quality-gate.yml 的「TiKV+drain」步骤一致。
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
bin="$(mktemp -d)"
trap 'rm -rf "$bin"' EXIT

if [[ -n "${SCK_CI_PINNED_TIKV_BIN_DIR:-}" ]]; then
  # The selected quality-gate job already restored/downloaded the exact pair.
  "$here/install-pinned-tikv.sh" "$SCK_CI_PINNED_TIKV_BIN_DIR" verify
  fixture_bin="$SCK_CI_PINNED_TIKV_BIN_DIR"
else
  "$here/install-pinned-tikv.sh" "$bin" false
  fixture_bin="$bin"
fi
export PD_BINARY="$fixture_bin/pd-server" TIKV_BINARY="$fixture_bin/tikv-server" FORK_BINARY="$bin/surreal"
"$here/extract-production-fork.sh" "$FORK_BINARY"
"$here/tikv-drain-fixture.sh" -- "$@"
