#!/usr/bin/env bash
# 本机截取 NSH 客户端四个主页面（桌面明/暗 + 窄屏），用于界面改动前后对比与验收。
#
# 用法：scripts/native-client/nsh-screenshots.sh <输出目录>
#
# - 走 `nsh test --target macos`：截图在进程内用 cacheDisplayInRect 生成，不需要屏幕录制权限。
# - 预览入口需要 github-manual-updates 的 manual_update_preview cfg；nsh 不支持传 cargo feature，
#   这里用 build.rs 读取的同名环境变量打开，并 touch build.rs 让 cfg 重新计算。
# - 与 cargo-guarded.sh 共用编译目录与本地 profile 覆盖，避免第二份 target 占满磁盘。
# - NSH CLI 用 install-nsh.py 的 v0.4.0 校验安装：NSH_CLI_DIR（默认 ~/.cache/surreal-ck/nsh-cli）。
set -euo pipefail

OUT="${1:?用法：$0 <输出目录>}"
mkdir -p "$OUT"
OUT="$(cd "$OUT" && pwd)"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
: "${NSH_CLI_DIR:=${XDG_CACHE_HOME:-$HOME/.cache}/surreal-ck/nsh-cli}"
: "${NSH_TARGET_DIR:=${XDG_CACHE_HOME:-$HOME/.cache}/surreal-ck/nsh-target}"
: "${NSH_MIN_FREE_GB:=8}"

if [[ ! -x "$NSH_CLI_DIR/nsh/bin/nsh" ]]; then
  echo "未找到 NSH CLI，先安装：" >&2
  echo "  python3 -c \"import importlib.util,pathlib; s=importlib.util.spec_from_file_location('i','$ROOT/scripts/native-client/install-nsh.py'); m=importlib.util.module_from_spec(s); s.loader.exec_module(m); m.install(pathlib.Path('$NSH_CLI_DIR'),'macos','arm64')\"" >&2
  exit 1
fi

free=$(df -Pk "${NSH_TARGET_DIR%/*}" 2>/dev/null | awk 'NR==2 { printf "%d", $4 / 1048576 }')
if (( ${free:-0} < NSH_MIN_FREE_GB )); then
  echo "[nsh-guard] 磁盘剩余 ${free}G，低于 ${NSH_MIN_FREE_GB}G，拒绝构建。" >&2
  exit 1
fi

export PATH="$NSH_CLI_DIR/nsh/bin:$PATH"
export CARGO_TARGET_DIR="$NSH_TARGET_DIR" CARGO_INCREMENTAL=0
export CARGO_PROFILE_DEV_DEBUG=line-tables-only RUSTUP_TOOLCHAIN="${NSH_TOOLCHAIN:-1.99.1}"
export CARGO_FEATURE_GITHUB_MANUAL_UPDATES=1

cd "$ROOT/native-client"
touch build.rs
{
  for scheme in light dark; do
    echo "await app.setColorScheme(\"$scheme\")"
    echo "await app.setViewport(1180, 780)"
    echo "await app.wait(600)"
    for page in 消息 会议 通讯录 设置; do
      echo "await app.press(\"$page\")"
      echo "await app.wait(500)"
      echo "await app.screenshot(\"$OUT/$scheme-$page.png\")"
    done
  done
  echo 'await app.setColorScheme("light")'
  echo 'await app.setViewport(420, 820)'
  echo 'await app.press("消息")'
  echo 'await app.wait(500)'
  echo "await app.screenshot(\"$OUT/narrow-消息.png\")"
} | nsh test --target macos nsh.json
# 恢复 build.rs 时间戳对 cfg 的影响：下次普通构建会按真实 feature 重新计算。
touch build.rs
echo "截图已保存到 $OUT" >&2
