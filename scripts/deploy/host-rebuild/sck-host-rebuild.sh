#!/bin/bash
# 整机重建编排：在全新主机上按恢复顺序重建 SurrealDB 生产栈。
# 用法：sck-host-rebuild.sh <阶段>  阶段见 cmd_help。所有路径/端口可由环境覆盖（演练用），
# 默认值为生产形态。密钥一律不写在脚本里：--secrets-file 指向维护者提供的 env 文件，
# 脚本只做存在性与格式检查。内部地址与主机细节不进公开仓库——见操作单占位符。
set -euo pipefail

# ---- 参数（默认生产形态，演练经环境文件覆盖）----
RB_TIKV_ROOT=${RB_TIKV_ROOT:-/opt/sck-tikv-251-retry2}
RB_PD_DATA=${RB_PD_DATA:-/var/lib/sck-tikv-pd-retry2}
RB_STORE_DATA=${RB_STORE_DATA:-/var/lib/sck-tikv-store-retry2}
RB_PD_PORT=${RB_PD_PORT:-32379}
RB_PD_PEER_PORT=${RB_PD_PEER_PORT:-32380}
RB_TIKV_PORT=${RB_TIKV_PORT:-32160}
RB_TIKV_STATUS_PORT=${RB_TIKV_STATUS_PORT:-32180}
RB_DB_PORT=${RB_DB_PORT:-18000}
RB_DB_COLOR=${RB_DB_COLOR:-blue}
RB_DB_IMAGE=${RB_DB_IMAGE:-}                       # 必需：release receipt 的镜像引用
RB_DB_EXPECT_COMMIT=${RB_DB_EXPECT_COMMIT:-}       # 必需：候选 fork 完整提交
RB_ETC_DB=${RB_ETC_DB:-/etc/surrealdb}
RB_ORIGIN_PORT=${RB_ORIGIN_PORT:-8080}
RB_ORIGIN_ENV=${RB_ORIGIN_ENV:-/etc/surreal-ck/server.env}
RB_CADDY_ETC=${RB_CADDY_ETC:-/etc/caddy}
RB_SCRATCH=${RB_SCRATCH:-/var/lib/surreal-ck-backup/scratch-rebuild}
RB_BACKUP_REMOTE=${RB_BACKUP_REMOTE:-}             # rclone remote:bucket/prefix
RB_BACKUP_OBJECT=${RB_BACKUP_OBJECT:-}             # 留空 = 取最新
RB_SYSTEMD_DIR=${RB_SYSTEMD_DIR:-/etc/systemd/system}
RB_REPO_DIR=${RB_REPO_DIR:-}                       # 仓库检出的 scripts/deploy 的父父目录
RB_SKIP_DATA=${RB_SKIP_DATA:-0}

die() { echo "ABORT: $*" >&2; exit 1; }
info() { echo "[rebuild] $*"; }
need() { command -v "$1" >/dev/null 2>&1 || die "缺少命令 $1（阶段 base 会安装）"; }

require_secret_env() {
  local name=$1 pattern=$2 desc=$3
  local val=${!name:-}
  [ -n "$val" ] || die "缺少密钥 $name（$desc）——由维护者经 --secrets-file 或环境提供"
  [[ "$val" =~ $pattern ]] || die "密钥 $name 格式不符（期望 $desc）"
}

load_secrets() {
  local f=${RB_SECRETS_FILE:-}
  [ -n "$f" ] || return 0
  [ -f "$f" ] || die "secrets 文件不存在：$f"
  # shellcheck disable=SC1090
  set -a; . "$f"; set +a
}

resolve_data_dir() {
  # /var/lib/sck-tikv-* 可能是符号链接——解析真实位置，不写死
  local p=$1
  if [ -L "$p" ]; then readlink -f "$p"; else echo "$p"; fi
}

# ---- 阶段 0：密钥与输入核验（只读，不装机）----
cmd_check_inputs() {
  load_secrets
  info "核验输入与密钥格式（不输出任何值）"
  [ -n "$RB_DB_IMAGE" ] || die "需要 RB_DB_IMAGE（release receipt 镜像引用）"
  [[ "$RB_DB_EXPECT_COMMIT" =~ ^[a-f0-9]{40}$ ]] || die "需要 RB_DB_EXPECT_COMMIT 完整 40 位提交"
  require_secret_env RB_BACKUP_KEY_FILE '.+' "备份解密私钥路径（PEM，维护者机器唯一一份）"
  require_secret_env RB_ROOT_CREDENTIALS '.+' "数据库 root 凭证 JSON 路径（{\"user\",\"password\"}）"
  require_secret_env RB_TIKV_TLS_KEY '.+' "TiKV mTLS 私钥 PEM 路径"
  require_secret_env RB_DB_ROOT_PASS '^.{8,}$' "新实例 root 密码（≥8 字符，写进 drain.netrc 与 surrealdb.env）"
  [ -n "$RB_BACKUP_REMOTE" ] && [[ "$RB_BACKUP_REMOTE" =~ ^[A-Za-z0-9_-]+:.+ ]] || die "需要 RB_BACKUP_REMOTE=rclone remote:bucket/prefix"
  for f in "$RB_BACKUP_KEY_FILE" "$RB_ROOT_CREDENTIALS" "$RB_TIKV_TLS_KEY"; do
    [ -r "$f" ] || die "密钥文件不可读：$f"
    [ "$(stat -c %a "$f")" -le 600 ] 2>/dev/null || info "警告：$f 权限宽于 600"
  done
  info "输入核验通过"
}

# ---- 阶段 1：基础系统 ----
cmd_base() {
  info "安装基础软件包"
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  apt-get install -y -qq podman crun caddy coturn iptables-persistent rclone openssl python3 curl jq netfilter-persistent >/dev/null
  # bun 与 livekit-server 为手动安装二进制——从官方发布取
  if ! command -v bun >/dev/null; then
    info "安装 bun"
    curl -fsSL https://bun.sh/install -o /tmp/bun-install.sh
    BUN_INSTALL=/usr/local bash /tmp/bun-install.sh >/dev/null 2>&1 || die "bun 安装失败"
    rm -f /tmp/bun-install.sh
  fi
  if ! command -v livekit-server >/dev/null; then
    info "livekit-server 需手动从 GitHub 发布页安装对应架构包（操作单第 7 段）"
  fi
  # 服务账户必须先于配置恢复就位——restore 按名字恢复属主，查不到即报错。
  # caddy/turnserver 由包安装创建；livekit 是手动二进制，这里显式建。
  id -u livekit >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin livekit
  info "base 完成（服务账户 livekit 已就位）"
}


# ---- 阶段 1.5：主机配置恢复（base 之后立即——tikv/db 的 env 都来自这里）----
cmd_restore_config() {
  load_secrets
  [ -n "$RB_REPO_DIR" ] || die "需要 RB_REPO_DIR"
  require_secret_env RB_BACKUP_KEY_FILE '.+' "备份解密私钥路径（与数据库备份同一证书体系）"
  [ -n "$RB_BACKUP_REMOTE" ] || die "需要 RB_BACKUP_REMOTE"
  local cert=${RB_HOST_CONFIG_CERT:-$RB_REPO_DIR/scripts/deploy/backup-window/backup-cert.pem}
  [ -r "$cert" ] || die "加密证书不可读：$cert（RB_HOST_CONFIG_CERT 可覆盖）"
  local obj=${RB_HOST_CONFIG_OBJECT:-}
  if [ -z "$obj" ]; then
    obj=$(rclone lsf --config "$RB_RCLONE_CONFIG" "$RB_BACKUP_REMOTE/host-config/" 2>/dev/null | sort | tail -1)
    [ -n "$obj" ] || die "远端 host-config/ 前缀无归档"
  fi
  info "恢复主机配置归档 $obj → ${RB_CONFIG_DEST:-/}（属主按名字恢复，账户须已就位）"
  python3 "$RB_REPO_DIR/scripts/deploy/host-rebuild/sck-host-config-backup.py" restore     --whitelist "$RB_REPO_DIR/scripts/deploy/host-rebuild/host-config-whitelist.txt"     --scratch "$RB_SCRATCH" --certificate "$cert" --key "$RB_BACKUP_KEY_FILE"     --rclone-config "$RB_RCLONE_CONFIG" --remote "$RB_BACKUP_REMOTE/host-config"     --object "$obj" ${RB_CONFIG_DEST:+--dest "$RB_CONFIG_DEST"} || die "主机配置恢复失败"
  info "主机配置恢复完成"
}

# ---- 阶段 2：TiKV 集群 ----
cmd_tikv() {
  load_secrets
  need podman; need openssl
  [ -x "$RB_TIKV_ROOT/bin/pd-server" ] || die "TiKV 二进制不在 $RB_TIKV_ROOT/bin——从备份介质或重新下载（操作单第 2 段）"
  mkdir -p "$RB_PD_DATA" "$RB_STORE_DATA" "$RB_TIKV_ROOT/logs"
  info "安装 TiKV systemd 单元（数据目录解析后：$(resolve_data_dir "$RB_STORE_DATA")）"
  # 单元模板由仓库 render 或 tikv 包自带 units/——优先用 tikv 目录内 units
  for u in sck-tikv-pd sck-tikv-store; do
    if [ -f "$RB_TIKV_ROOT/units/$u.service" ]; then
      install -m 644 "$RB_TIKV_ROOT/units/$u.service" "$RB_SYSTEMD_DIR/$u.service"
    else
      die "缺少单元模板 $RB_TIKV_ROOT/units/$u.service"
    fi
  done
  systemctl daemon-reload
  systemctl enable --now sck-tikv-pd.service
  sleep 3
  systemctl enable --now sck-tikv-store.service
  info "等待 store Up"
  local deadline=$((SECONDS + 300))
  while [ $SECONDS -lt $deadline ]; do
    local st
    st=$(curl -sf --cacert "$RB_TIKV_ROOT/ca.pem" --cert "$RB_TIKV_ROOT/pd/tls.pem" --key "$RB_TIKV_ROOT/pd/tls.key" \
      "https://127.0.0.1:$RB_PD_PORT/pd/api/v1/stores" 2>/dev/null | python3 -c 'import sys,json;print(json.load(sys.stdin)["stores"][0]["store"]["state_name"])' 2>/dev/null || echo "")
    [ "$st" = "Up" ] && { info "TiKV store Up"; return 0; }
    sleep 3
  done
  die "TiKV store 300 秒内未 Up"
}

# ---- 阶段 3：数据库（蓝绿 blue 单色）----
cmd_db() {
  load_secrets
  need podman
  info "拉取数据库镜像 $RB_DB_IMAGE"
  podman pull "$RB_DB_IMAGE" || die "镜像拉取失败——核对 receipt 或改用 oci-archive 导入"
  local ver
  ver=$(podman run --rm "$RB_DB_IMAGE" version 2>/dev/null | head -1 || true)
  [[ "$ver" == *"$RB_DB_EXPECT_COMMIT"* ]] || die "版本门：镜像 version「$ver」不含候选提交 $RB_DB_EXPECT_COMMIT"
  mkdir -p "$RB_ETC_DB/blue-green"
  install -m 600 /dev/null "$RB_ETC_DB/drain.netrc"
  printf 'machine 127.0.0.1\nlogin root\npassword %s\n' "$RB_DB_ROOT_PASS" > "$RB_ETC_DB/drain.netrc"
  install -m 640 /dev/null "$RB_ETC_DB/surrealdb.env"
  printf 'SURREAL_USER=root\nSURREAL_PASS=%s\n' "$RB_DB_ROOT_PASS" > "$RB_ETC_DB/surrealdb.env"
  # 蓝绿 unit.env + 模板单元
  printf 'SURREAL_BG_PORT=%s\nSURREAL_BG_SOLE_WRITER=false\n' "$RB_DB_PORT" > "$RB_ETC_DB/blue-green/$RB_DB_COLOR.unit.env"
  [ -n "$RB_REPO_DIR" ] || die "需要 RB_REPO_DIR 指向仓库检出（取 surrealdb-bg@.service 模板）"
  install -m 644 "$RB_REPO_DIR/scripts/deploy/surrealdb-bg@.service" "$RB_SYSTEMD_DIR/surrealdb-bg@.service"
  systemctl daemon-reload
  systemctl enable --now "surrealdb-bg@$RB_DB_COLOR.service"
  info "等待数据库健康"
  local deadline=$((SECONDS + 180))
  while [ $SECONDS -lt $deadline ]; do
    curl -sf "http://127.0.0.1:$RB_DB_PORT/health" >/dev/null 2>&1 && { info "数据库健康"; return 0; }
    sleep 2
  done
  die "数据库 180 秒内未健康"
}

# ---- 阶段 4：数据恢复 ----
cmd_restore_data() {
  load_secrets
  [ "$RB_SKIP_DATA" = 1 ] && { info "跳过数据恢复（RB_SKIP_DATA=1）"; return 0; }
  [ -n "$RB_REPO_DIR" ] || die "需要 RB_REPO_DIR"
  mkdir -p "$RB_SCRATCH"; chmod 700 "$RB_SCRATCH"
  local obj_args=()
  [ -n "$RB_BACKUP_OBJECT" ] || die "需要 RB_BACKUP_OBJECT 归档名（恢复必须显式指定，演练实证）"
  obj_args=(--object "$RB_BACKUP_OBJECT")
  [[ "${RB_BACKUP_SHA256:-}" =~ ^[a-f0-9]{64}$ ]] || die "需要 RB_BACKUP_SHA256 独立校验值（64 位 hex，维护者从回执/异地清单核对后提供）"
  obj_args+=(--sha256 "$RB_BACKUP_SHA256")
  info "从 $RB_BACKUP_REMOTE 解密恢复（对象：${RB_BACKUP_OBJECT:-最新}）"
  python3 "$RB_REPO_DIR/scripts/deploy/surrealdb-offsite-backup.py" restore \
    --endpoint "http://127.0.0.1:$RB_DB_PORT" --backend tikv --git-sha "$RB_DB_EXPECT_COMMIT" \
    --credentials "$RB_ROOT_CREDENTIALS" --scratch "$RB_SCRATCH" \
    --certificate "$RB_TIKV_RESTORE_CERT" --key "$RB_BACKUP_KEY_FILE" \
    --rclone-config "$RB_RCLONE_CONFIG" --remote "$RB_BACKUP_REMOTE" \
    --confirm-isolated-target "${obj_args[@]+"${obj_args[@]}"}"
  info "数据恢复完成"
}

# ---- 阶段 5：origin（Bun 后端）----
cmd_origin() {
  load_secrets
  [ -f "$RB_ORIGIN_ENV" ] || die "origin 环境文件 $RB_ORIGIN_ENV 不存在——由维护者从密钥清单恢复（格式检查见操作单）"
  [ -n "$RB_REPO_DIR" ] || die "需要 RB_REPO_DIR"
  install -m 644 "$RB_REPO_DIR/scripts/deploy/units/surreal-ck-hono.service" "$RB_SYSTEMD_DIR/" 2>/dev/null \
    || info "警告：仓库无预制 hono 单元，按生产释放流程的单元模板手写（操作单第 5 段）"
  systemctl daemon-reload
  systemctl enable --now surreal-ck-hono.service || die "origin 启动失败——先看 journalctl -u surreal-ck-hono"
  local deadline=$((SECONDS + 120))
  while [ $SECONDS -lt $deadline ]; do
    curl -sf "http://127.0.0.1:$RB_ORIGIN_PORT/health" >/dev/null 2>&1 && { info "origin 健康"; return 0; }
    sleep 2
  done
  die "origin 120 秒内未健康"
}

# ---- 阶段 9：核验 ----
cmd_verify() {
  load_secrets
  info "核验：读写 + 实时更新"
  python3 - "$RB_DB_PORT" "$RB_DB_ROOT_PASS" << 'PYEOF'
import json, sys, urllib.request
port, password = sys.argv[1], sys.argv[2]
def sql(q):
    req = urllib.request.Request(f"http://127.0.0.1:{port}/sql", data=q.encode(),
        headers={"NS": "main", "DB": "ws", "Accept": "application/json"},
        method="POST")
    import base64
    req.add_header("Authorization", "Basic " + base64.b64encode(f"root:{password}".encode()).decode())
    with urllib.request.urlopen(req) as r:
        return json.loads(r.read())
r = sql("CREATE rebuild_probe SET at = time::now() RETURN AFTER; SELECT count() FROM rebuild_probe GROUP ALL;")
print("[verify]", json.dumps(r)[:200])
PYEOF
  info "核验通过（实时更新核验见操作单——需 WS 客户端）"
}

cmd_help() {
  cat << 'EOF'
阶段（按恢复顺序执行）：
  check-inputs   密钥与输入格式核验（只读，第一步）
  base           基础软件包（podman/caddy/coturn/rclone/bun…）+ 服务账户
  restore-config 从加密归档恢复主机配置（/etc 各件，按属主名恢复）
  tikv           TiKV+PD 安装启动（需 mTLS 证书就位）
  db             SurrealDB 蓝绿单色安装（版本门硬校验）
  restore-data   从加密异地备份恢复全部数据
  origin         Bun 后端安装启动
  verify         读写/实时核验
用法：RB_SECRETS_FILE=<path> sck-host-rebuild.sh <阶段>
EOF
}

case "${1:-help}" in
  check-inputs) cmd_check_inputs ;;
  base) cmd_base ;;
  restore-config) cmd_restore_config ;;
  tikv) cmd_tikv ;;
  db) cmd_db ;;
  restore-data) cmd_restore_data ;;
  origin) cmd_origin ;;
  verify) cmd_verify ;;
  *) cmd_help ;;
esac
