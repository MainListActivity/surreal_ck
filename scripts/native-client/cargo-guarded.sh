#!/usr/bin/env bash
# NSH 原生客户端本地编译防护。
#
# 用法（参数原样转给 cargo）：
#   scripts/native-client/cargo-guarded.sh check --manifest-path native-client/Cargo.toml --features desktop
#   scripts/native-client/cargo-guarded.sh test  --manifest-path native-client/Cargo.toml --lib --tests
#   scripts/native-client/cargo-guarded.sh run   --manifest-path native-client/Cargo.toml --features desktop
#
# 做四件事，避免本机磁盘被 target/ 撑满：
#   1. 所有 worktree 共用一个编译目录（NSH_TARGET_DIR），依赖只编译、只存一份；
#   2. 本地 dev/test 构建只保留行号调试信息并关闭增量编译，体积约为默认的三分之一；
#   3. 编译前检查剩余空间，低于 NSH_MIN_FREE_GB 直接拒绝；
#   4. 编译目录超过 NSH_MAX_TARGET_GB 时先删增量缓存，仍超限则整目录清理后重编。
#
# 只用环境变量覆盖本地构建，不修改 Cargo.toml 的 profile，CI 与正式发布构建不受影响。
set -euo pipefail

: "${NSH_TARGET_DIR:=${XDG_CACHE_HOME:-$HOME/.cache}/surreal-ck/nsh-target}"
: "${NSH_MIN_FREE_GB:=8}"
: "${NSH_MAX_TARGET_GB:=12}"
# 与 native-client-release.yml 保持同一工具链，避免本机默认 stable 版本过旧。
: "${NSH_TOOLCHAIN:=1.99.1}"

if [[ $# -eq 0 ]]; then
  sed -n '2,16p' "$0" | sed 's/^# \{0,1\}//'
  exit 2
fi

mkdir -p "$NSH_TARGET_DIR"

free_gb() {
  # df -Pk：POSIX 输出，第 4 列为可用 KiB；macOS 与 Linux 一致。
  df -Pk "$NSH_TARGET_DIR" | awk 'NR==2 { printf "%d", $4 / 1048576 }'
}

target_gb() {
  du -sk "$NSH_TARGET_DIR" 2>/dev/null | awk '{ printf "%d", $1 / 1048576 }'
}

trim_target() {
  local size
  size=$(target_gb)
  if (( size <= NSH_MAX_TARGET_GB )); then
    return
  fi
  echo "[nsh-guard] 编译目录 ${size}G 超过上限 ${NSH_MAX_TARGET_GB}G，先清理增量缓存" >&2
  find "$NSH_TARGET_DIR" -maxdepth 3 -type d -name incremental -prune -exec rm -rf {} + 2>/dev/null || true
  size=$(target_gb)
  if (( size > NSH_MAX_TARGET_GB )); then
    echo "[nsh-guard] 仍为 ${size}G，整目录清理后重新编译" >&2
    rm -rf "${NSH_TARGET_DIR:?}"/*
  fi
}

trim_target

free=$(free_gb)
if (( free < NSH_MIN_FREE_GB )); then
  cat >&2 <<EOF
[nsh-guard] 磁盘剩余 ${free}G，低于下限 ${NSH_MIN_FREE_GB}G，已拒绝编译。
  - 清理共享编译目录：rm -rf "$NSH_TARGET_DIR"
  - 查找其他 worktree 的旧产物：find ~ -maxdepth 6 -name CACHEDIR.TAG -path '*/target/*'
  - 只做类型检查（几乎不占空间）：$0 check ...
EOF
  exit 1
fi

export CARGO_TARGET_DIR="$NSH_TARGET_DIR"
export CARGO_INCREMENTAL=0
export CARGO_PROFILE_DEV_DEBUG="${CARGO_PROFILE_DEV_DEBUG:-line-tables-only}"
export CARGO_PROFILE_TEST_DEBUG="${CARGO_PROFILE_TEST_DEBUG:-line-tables-only}"

echo "[nsh-guard] target=$NSH_TARGET_DIR 剩余=${free}G 上限=${NSH_MAX_TARGET_GB}G" >&2
status=0
# 第三方依赖完全不带调试信息，进一步压缩 deps/ 体积。
cargo "+$NSH_TOOLCHAIN" --config 'profile.dev.package."*".debug=false' "$@" || status=$?
echo "[nsh-guard] 完成：编译目录 $(target_gb)G，剩余 $(free_gb)G" >&2
exit "$status"
