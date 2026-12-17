#!/usr/bin/env bash
# sck-bg-install.sh —— 一条命令装齐蓝绿部署全套文件。
#
# 解决生产 adopt 暴露的问题：操作单没写谁安装 surrealdb-bg@.service、脚本路径在主机上
# 不存在、会议检查脚本没说要一起带上——逐件手工拷贝既错漏又不可审计。
#
# 用法（root）：
#   bash sck-bg-install.sh <40位提交sha>
#   bash sck-bg-install.sh <40位提交sha> --expect-sha256 <清单文件>
#
# 行为：
#   1. 从 GitHub raw 按指定提交取齐全部文件（提交 sha 即内容寻址锚点——
#      40 位全写，不接受短 sha/分支名，防止取到漂移内容）。
#   2. 每件算 sha256 打印出来；给 --expect-sha256 时逐件与清单比对，不符即中止。
#      清单格式: <64hex>  <文件名>（sha256sum 输出格式）。
#   3. 装到固定目录 /usr/local/sbin（可执行）与 /etc/systemd/system（模板单元），
#      写安装回执 /var/lib/surrealdb-blue-green/install-receipt.json。
#
# 装齐的清单（缺一即中止，不允许半套）：
#   /usr/local/sbin/surrealdb-bg-update.sh        主脚本
#   /usr/local/sbin/surrealdb-bg-configure.py     配置生成器（与主脚本同目录依赖）
#   /usr/local/sbin/sck-pre-adopt-verify.sh       生产形态核对
#   /usr/local/sbin/sck-rowcount-snapshot.py      行数+主键指纹快照
#   /usr/local/sbin/meeting-deploy-gate.sh        会议房间门（核对脚本第 14 项依赖）
#   /etc/systemd/system/surrealdb-bg@.service     模板单元
set -euo pipefail

fail() { printf 'ABORT: %s\n' "$*" >&2; exit 1; }
note() { printf '%s\n' "$*"; }
[[ $(id -u) == 0 ]] || fail "需要 root 执行（sudo）"

COMMIT=${1:-}
EXPECT=${3:-}
[[ $COMMIT =~ ^[0-9a-f]{40}$ ]] || fail "用法: $0 <40位提交sha> [--expect-sha256 <清单文件>]——必须完整 40 位，不接受短 sha/分支名"
[[ ${2:-} == "" || $2 == "--expect-sha256" ]] || fail "未知参数: $2"

REPO=MainListActivity/surreal_ck
BASE="https://raw.githubusercontent.com/$REPO/$COMMIT/scripts/deploy"

# 目标路径 -> 仓库内文件名
declare -A FILES=(
  [/usr/local/sbin/surrealdb-bg-update.sh]=surrealdb-bg-update.sh
  [/usr/local/sbin/surrealdb-bg-configure.py]=surrealdb-bg-configure.py
  [/usr/local/sbin/sck-pre-adopt-verify.sh]=sck-pre-adopt-verify.sh
  [/usr/local/sbin/sck-rowcount-snapshot.py]=sck-rowcount-snapshot.py
  [/usr/local/sbin/meeting-deploy-gate.sh]=meeting-deploy-gate.sh
  [/etc/systemd/system/surrealdb-bg@.service]=surrealdb-bg@.service
)

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

note "== 取齐文件（提交 ${COMMIT:0:12}…） =="
declare -A SUMS=()
for dest in "${!FILES[@]}"; do
  name=${FILES[$dest]}
  curl -fsSL --max-time 30 "$BASE/$name" -o "$TMP/$name" || fail "下载失败: $name（提交存在？路径存在？）"
  sum=$(sha256sum "$TMP/$name" | awk '{print $1}')
  SUMS[$name]=$sum
  note "  $name  sha256:${sum:0:16}…"
done

if [[ -n $EXPECT ]]; then
  note "== 核对 sha256 清单 =="
  [[ -f $EXPECT ]] || fail "清单文件不存在: $EXPECT"
  bad=0
  for dest in "${!FILES[@]}"; do
    name=${FILES[$dest]}
    want=$(awk -v n="$name" '$2 == n || $2 == "*"n {print $1}' "$EXPECT" | head -1)
    [[ -n $want ]] || { note "  !! 清单缺 $name"; bad=1; continue; }
    [[ $want == "${SUMS[$name]}" ]] || { note "  !! $name 哈希不符"; bad=1; }
  done
  (( bad == 0 )) || fail "清单核对失败——拒绝安装"
  note "  全部一致"
fi

note "== 安装 =="
for dest in "${!FILES[@]}"; do
  name=${FILES[$dest]}
  install -m 755 "$TMP/$name" "$dest.tmp" || fail "写 $dest 失败"
  mv "$dest.tmp" "$dest"
  note "  $dest"
done
# 模板单元不是可执行位语义——统一 755 无害但规范 644
chmod 644 /etc/systemd/system/surrealdb-bg@.service
systemctl daemon-reload

mkdir -p /var/lib/surrealdb-blue-green; chmod 700 /var/lib/surrealdb-blue-green
python3 - "$COMMIT" << 'PY'
import json, sys, time
receipt = {"commit": sys.argv[1], "installed_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
with open("/var/lib/surrealdb-blue-green/install-receipt.json", "w") as f:
    json.dump(receipt, f)
PY
note "== 完成：提交 ${COMMIT:0:12}… 已装齐，回执在 /var/lib/surrealdb-blue-green/install-receipt.json =="
note "下一步：surrealdb-bg-update.sh preflight；模板单元变更已 daemon-reload"
