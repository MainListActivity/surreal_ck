#!/usr/bin/env bash
# 在生产主机上执行的 origin 激活工具：激活在分离的工作进程中完成，状态写入主机状态文件。
# 用法：
#   origin-release.sh --launch <release-id> <archive> <env-additions> <sha> <approval-ref> <deployment-id>
#       登记激活并以 nohup 启动分离工作进程，确认交接后返回。退出码：0 已登记或已存在；
#       75 忙（另一激活持锁）；76 存在已中断的激活（输出 interrupted=<id>，需先 --recover）；
#       2 上传件或参数校验失败（此时未登记、未停服）。
#   origin-release.sh --status <release-id>     只读：状态、阶段、previous、current 与 unit 白名单字段。
#   origin-release.sh --log <release-id>        只读：该激活日志末尾 200 行。
#   origin-release.sh --recover <release-id>    对已中断（工作进程消失且未终态）的激活，分离执行：健康则收敛，否则回滚到登记的 previous。
#   origin-release.sh <release-id> <archive> [env-additions-file]   前台执行（运维与测试用，CI 不使用）。
# 健康失败或工作进程被终止时，恢复登记的 previous release 与 server.env。
set -euo pipefail

root=${ORIGIN_ROOT:-/home/ubuntu/surreal_ck}
service=${ORIGIN_SERVICE:-surreal-ck-hono}
env_file=${ORIGIN_ENV_FILE:-/etc/surreal-ck/server.env}
health_url=${ORIGIN_HEALTH_URL:-http://127.0.0.1:8080/health}
keep=${ORIGIN_KEEP_RELEASES:-8}
# 零停机桥接：重启正式 unit 前，先在旁路端口以 transient unit 拉起新发布（只服务 HTTP、不跑后台循环），
# Caddy 以 lb_policy first 在 8080 不可用时转发到桥接端口；正式进程健康后停掉桥接。ORIGIN_BRIDGE=0 关闭。
bridge_enabled=${ORIGIN_BRIDGE:-1}
bridge_unit=${ORIGIN_BRIDGE_UNIT:-${service}-bridge}
bridge_port=${ORIGIN_BRIDGE_PORT:-8081}
bridge_health_url=${ORIGIN_BRIDGE_HEALTH_URL:-http://127.0.0.1:${bridge_port}/health}
bridge_health_cs=$(( ${ORIGIN_BRIDGE_HEALTH_TIMEOUT_SEC:-600} * 100 ))
bridge_settle_sec=${ORIGIN_BRIDGE_SETTLE_SEC:-5}
# 同端口交接（SO_REUSEPORT）：桥接与正式 unit 同绑主端口进入内核分发组，全程至少一个
# 健康进程服务——不依赖 Caddy 回退时序。旧二进制（无 reusePort）占用主端口时桥接 bind
# 失败自动回退 8081 旁路桥接，行为与此前一致。
# 主端口默认从 health_url 提取（正式 unit 实际监听端口的唯一可信来源），env 覆盖优先。
main_port=${ORIGIN_MAIN_PORT:-$(printf '%s' "$health_url" | sed -n 's|^https\?://[^:/]*:\([0-9]*\)/.*|\1|p')}
main_port=${main_port:-8080}
sameport_mode=0
sameport_sha=
bun_bin=${ORIGIN_BUN_BIN:-$HOME/.bun/bin/bun}
staging_dir=${ORIGIN_STAGING_DIR:-/tmp}
export PATH="$HOME/.bun/bin:$PATH"

state_dir="$root/deploy-state"
lock_dir="$state_dir/lock"
env_dir="$root/backups/env"
bridge_log="$state_dir/bridge.log"

# 当前激活上下文：由 launch / worker / recover / 前台入口分别填充。
release_id=""
release=""
sha=""
previous=""
archive=""
env_additions=""
approval_ref=""
deployment_id=""
env_backup=""
state_file=""
log_file=""
worker_pid=""
created_at=""
updated_at=""
state=""
note=""
alert_note=""
phase=init
timed_phase=""
phase_started_sec=0
settled=0
svc_touched=0
env_dirty=0
switched=0
bridge_up=0

health_clock_cs() {
  local uptime
  uptime=$(cat /proc/uptime) || return 1
  [[ "$uptime" =~ ^([0-9]+)\.([0-9]{2})[[:space:]] ]] || return 1
  printf '%s\n' "$((10#${BASH_REMATCH[1]} * 100 + 10#${BASH_REMATCH[2]}))"
}

# D42 后 optional/conditional 能力缺省关闭不置 degraded；degraded 只表示
# 数据面异常或真实配置缺陷。因此发布健康重新严格要求 status=ok。
# 唯一过渡例外：D42 前的 current/rollback 目标无法区分 typesafe 主动关闭与配置缺陷；
# 生产已按 ADR 用 UNSET 主动关闭 ai-decision-model，所以仅接受「只有 ai-decision-model」
# 的旧版 config degraded。多任一其他功能仍失败。只读 JSON 顶层，不误用嵌套的健康状态。
health_body_operational() {
  python3 -c '
import json, sys
body = json.load(sys.stdin)
legacy = (body.get("status") == "degraded" and
          body.get("config") == {"ok": False, "featuresMisconfigured": ["ai-decision-model"]})
sys.exit(0 if body.get("surrealdb") == "up" and (body.get("status") == "ok" or legacy) else 1)
' 2>/dev/null
}

# unit_dead <unit>：只有明确的 failed / inactive 才算退出；启动中、查询失败都不算。
unit_dead() {
  local value
  value=$(sudo -n systemctl show "$1" -p ActiveState --value 2>/dev/null) || return 1
  [ "$value" = failed ] || [ "$value" = inactive ]
}

# healthy [url] [window-cs] [unit]：默认探测正式端口，窗口 240 秒。
# 给出 unit 时，该进程退出即返回 1，不等窗口走完。
healthy() {
  local url=${1:-$health_url} window=${2:-24000} watched=${3:-}
  local now deadline remaining limit pause duration body matched
  now=$(health_clock_cs) || return 1
  deadline=$((now + window))
  while (( (remaining = deadline - now) > 0 )); do
    # 为末秒保留短间隔重试，不让一次探测耗尽末秒。
    if ((remaining > 100)); then
      limit=$((remaining - 100 < 500 ? remaining - 100 : 500))
    else
      limit=$((remaining < 20 ? remaining : 20))
    fi
    printf -v duration '%d.%02d' "$((limit / 100))" "$((limit % 100))"
    matched=0
    if body=$(curl -fsS --max-time "$duration" "$url" 2>/dev/null) \
      && health_body_operational <<<"$body"; then
      matched=1
    fi
    now=$(health_clock_cs) || return 1
    if ((matched && now <= deadline)); then
      return 0
    fi
    if [ -n "$watched" ] && unit_dead "$watched"; then
      return 1
    fi
    remaining=$((deadline - now))
    if ((remaining <= 0)); then
      break
    elif ((remaining > 100)); then
      pause=$((remaining - 100 < 300 ? remaining - 100 : 300))
    else
      pause=$((remaining < 10 ? remaining : 10))
    fi
    printf -v duration '%d.%02d' "$((pause / 100))" "$((pause % 100))"
    sleep "$duration"
    now=$(health_clock_cs) || return 1
  done
  return 1
}

# 版本读回失败或在比较期间发生变化时，不得复用该指纹。
bun_version_matches() {
  local observed
  observed=$("$bun_bin" --no-env-file --version 2>/dev/null) && [ "$observed" = "$1" ]
}

# probe_identity_once <url> <want_pid> <want_sha>：单发身份化健康探测。
# 同端口分发组内命中任一 socket 都可能拿到 200——只有响应头 x-origin-pid /
# x-origin-release 同时匹配目标进程，才证实它单独健康且已在组内服务。
probe_identity_once() {
  local url=$1 want_pid=$2 want_sha=$3
  [[ "$want_pid" =~ ^[1-9][0-9]*$ && "$want_sha" =~ ^[0-9a-f]{40}$ ]] || return 1
  local body headers pid sha
  headers=$(mktemp) || return 1
  body=$(curl -fsS --max-time 5 -D "$headers" "$url" 2>/dev/null)
  local rc=$?
  if [ "$rc" -eq 0 ] && health_body_operational <<<"$body"; then
    pid=$(grep -i '^x-origin-pid:' "$headers" | tr -d '\r' | awk '{print $2}')
    sha=$(grep -i '^x-origin-release:' "$headers" | tr -d '\r' | awk '{print $2}')
    rm -f "$headers"
    [ "$pid" = "$want_pid" ] && [ "$sha" = "$want_sha" ]
    return
  fi
  rm -f "$headers"
  return 1
}

# wait_identity <url> <pid-source> <want_sha> <window-cs> <label>：窗口内循环身份化探测。
# pid-source 为 main 时每轮重读 MainPID——崩溃循环中 pid 会变，活到哪代算哪代。
# 返回 0=观测到目标进程健康在组；1=窗口耗尽。
wait_identity() {
  local url=$1 pid_source=$2 want_sha=$3 window=$4 label=$5
  local now deadline pid
  now=$(health_clock_cs) || return 1
  deadline=$((now + window))
  while (( (deadline - now) > 0 )); do
    if [ "$pid_source" = main ]; then
      pid=$(sudo -n systemctl show "$service" -p MainPID --value 2>/dev/null || true)
    else
      pid=$(sudo -n systemctl show "$bridge_unit" -p MainPID --value 2>/dev/null || true)
    fi
    if [ -n "$pid" ] && [ "$pid" != 0 ] && probe_identity_once "$url" "$pid" "$want_sha"; then
      return 0
    fi
    sleep 2
    now=$(health_clock_cs) || return 1
  done
  echo "$label: identity pid+sha never observed within window" >&2
  return 1
}

point_to() {
  require_owned_lock
  ln -sfn "$1" "$root/current.next"
  require_owned_lock
  mv -T "$root/current.next" "$root/current"
}

# current_target：输出 current 当前指向的发布目录；current 缺失（不是符号链接）时输出空，即无 previous。
# 不直接用 readlink -f：GNU 对不存在的路径仍返回原路径，BSD 则失败，同一缺失状态会得到不同的 previous。
current_target() {
  if [ -L "$root/current" ]; then
    readlink -f "$root/current" 2>/dev/null || true
  fi
}

# 拒绝/中止路径统一恢复 live env：先写临时文件再 mv 覆盖——若直接
# cat > $env_file，重定向会先于 cat 失败截断目标，把 env 清成空文件。
# 恢复失败显式中止（备份仍在 $env_backup 供人工排查），不静默留下
# 被增改的 env，否则原服务下次重启会读到一次被拒绝发布的配置。
restore_env_command() {
  # 部署用户可能仅拥有 server.env，而父目录仍由 root 管理（0750）。
  # 原子替换需要父目录写权；不放宽目录权限，也不退回截断 live 文件。
  if [ -w "$(dirname "$env_file")" ]; then
    "$@"
  else
    sudo -n "$@"
  fi
}

restore_env() {
  require_owned_lock
  local tmp="$env_file.restore.$$"
  # tmp 保留受保护备份的所有者与属性；切换前再明确收紧为 0600。
  if restore_env_command cp -p "$env_backup" "$tmp" \
    && restore_env_command chmod 600 "$tmp" \
    && require_owned_lock \
    && restore_env_command mv -f "$tmp" "$env_file"; then
    return 0
  fi
  restore_env_command rm -f "$tmp" || true
  echo "release aborted: env restore failed; backup kept at $env_backup" >&2
  exit 1
}

# LCA13 撤销兼容门禁：content_grant_revocation 是追加式撤销事实，只能由
# 含本门禁代码的 origin 进程经 entitlement.gift 能力端点写入。不含撤销
# 过滤的目标会把已撤销赠送静默复活（越权）。
#
# 语义：目标含过滤 → 放行。否则停掉 origin 服务（冻结唯一撤销写入路径），
# 静置 DRAIN_SEC 排空停服前已被引擎接收的 in-flight 写入，再用受控检查器
# 读 _system 撤销计数 → 有撤销或无法证明为空即拒绝；服务在「检查→调用方
# 完成切换并重启」全程保持停止。拒绝时本函数把服务拉回运行，调用方直接退出。
target_has_revocation_filter() {
  grep -rqs "content_grant_revocation" "$1/server/src/product-entitlement"
}

# 受控检查器定位：优先本次发布包，其次回退目标/current，再其次任何留存
# （keep 窗口内）的含门禁发布目录。全都没有 → 无法证明安全 → 拒绝。
find_revocation_checker_dir() {
  local d
  for d in "$release" "$previous" "$(readlink -f "$root/current" 2>/dev/null)" \
           $(ls -1dt "$root"/releases/*/ 2>/dev/null); do
    if [ -n "$d" ] && [ -f "$d/server/src/db/grant-revocation-check-cli.ts" ]; then
      printf '%s\n' "$d/server"
      return 0
    fi
  done
  return 1
}

# 撤销存在性受控检查：0=无撤销、1=有撤销、2=无法证明（失败按不安全处理）。
# 输出必须恰好含一行 grant_revocations=<规范非负整数>，其余行为工具噪声予以忽略。
# 子串匹配不可用：grant_revocations=00、同一输出含 0 与 3 两行都必须拒绝。
grant_revocations_present() {
  local server_dir="$1"
  local output matches count rc=0
  output=$(cd "$server_dir" \
    && bun run --env-file="$env_file" src/db/grant-revocation-check-cli.ts 2>&1) || rc=$?
  if [ "$rc" -ne 0 ]; then
    echo "revocation gate: check command failed (rc=$rc): $output" >&2
    return 2
  fi
  echo "revocation gate: $output (checker dir: $server_dir)" >&2
  matches=$(printf '%s\n' "$output" | grep -E '^grant_revocations=' || true)
  count=$(printf '%s' "$matches" | grep -c . || true)
  if [ "$count" != 1 ]; then
    echo "revocation gate: checker output must contain exactly one grant_revocations line; cannot prove safety" >&2
    return 2
  fi
  if [[ "$matches" =~ ^grant_revocations=0$ ]]; then
    return 0
  fi
  if [[ "$matches" =~ ^grant_revocations=[1-9][0-9]*$ ]]; then
    return 1
  fi
  echo "revocation gate: grant_revocations value is not a canonical count; cannot prove safety" >&2
  return 2
}

# 门禁拒绝后的服务处置。restore（前向激活：被冻结的是原 current）拉回原服务，即使带病也好过授权语义回退；
# 拉起前必须先恢复 server.env：服务只能以激活前的配置启动，不得以已被拒绝的增改启动。
# restore_env 失败时直接退出，服务保持停止（ensure_service_running 在 env 未恢复时不拉起）。
# hold（回滚：被拒的是 previous）不拉起被拒目标，保持冻结态并留痕，由运维决定（见 runbook）。
revival_after_refusal() {
  if [ "${1:-restore}" = hold ]; then
    echo "revocation gate: $service is left stopped (rollback target refused; not restarted by rollback)" >&2
    return 0
  fi
  if [ "$env_dirty" = 1 ]; then
    phase=env-restore
    restore_env
    env_dirty=0
  fi
  require_owned_lock
  sudo -n systemctl start "$service" || echo "revocation gate: WARN failed to restore $service" >&2
}

# 第二参数 policy：restore（默认，前向激活，拉回被冻结的原 current）或 hold（回滚，被拒的是 previous，
# 门禁拒绝后不拉起它）。拒绝时的服务处置统一由 revival_after_refusal 决定。
require_revocation_compat() {
  local target="$1" policy="${2:-restore}"
  if target_has_revocation_filter "$target"; then
    return 0
  fi
  echo "revocation gate: $target lacks revocation filtering; freezing writes (systemctl stop $service)" >&2
  # 本函数在 if 条件中被调用，errexit 被抑制：stop 失败不会中断脚本，必须显式检查。
  # stop 报错但服务已不活跃（进程已死/已失败）同样是成立的冻结态可放行；
  # 服务仍活跃、或状态不可证明（is-active 查询失败/异常态）→ 冻结不成立 → 拒绝。
  require_owned_lock
  if ! sudo -n systemctl stop "$service"; then
    local state
    state=$(systemctl is-active "$service" 2>/dev/null || true)
    if [ "$state" != "inactive" ] && [ "$state" != "failed" ]; then
      echo "revocation gate: systemctl stop $service failed and state='$state' (not confirmed stopped); refusing" >&2
      revival_after_refusal "$policy"
      return 1
    fi
    echo "revocation gate: stop reported failure but $service is already $state; freeze holds" >&2
  fi
  # 排空窗口：进程停止前已被引擎接收的撤销写入可能在停服后落库
  # （响应丢失但提交成功）。停服后先静置再查计数，覆盖该 in-flight 窗口。
  sleep "${REVOCATION_GATE_DRAIN_SEC:-3}"
  local server_dir=""
  local verdict=0
  if server_dir=$(find_revocation_checker_dir); then
    grant_revocations_present "$server_dir" || verdict=$?
  else
    echo "revocation gate: no revocation checker available on this host; cannot prove safety" >&2
    verdict=2
  fi
  if [ "$verdict" -ne 0 ]; then
    echo "revocation gate: refusing to activate $target" >&2
    revival_after_refusal "$policy"
    return 1
  fi
  # 服务保持停止：调用方随即完成 point_to + restart；冻结覆盖检查到切换全程。
}

# LCA10 试用来源门禁：POST /api/workspaces 是公共创建入口。LCA10 之前的 origin
# 在 canCreate 成立后直接以隐式 trial 来源供应（路由内硬编码 resourceSource，
# 不读 pro_trial_configuration/pro_trial_eligibility）；把这样的旧 origin 回滚/
# 恢复为 current，会在人工处置前重新打开隐式试用创建。
#
# 语义断言（可执行、纯静态）——以正向契约为准，不是「没命中某种危险拼写」：
#   1) 公共创建入口处于显式关闭契约：workspaces.ts 必须命中
#      workspace-commercial-source-required（LCA10 起公共入口对创建一律 409
#      拒绝并指向显式入口）；
#   2) 公共创建入口不再发起任何工作区供应调用（直接/间接来源赋值都涵盖）；
#   3) 纵深防御：已知 trial 来源键值拼写（含冒号前后空白、引号/模板串变体）一律拒绝；
#   4) 显式受控试用入口在场且为配置驱动实现（pro-trial.ts 必须引用
#      pro_trial_configuration，占位文件不算），并被 app.ts 挂载。
# 目标树缺失/不可读/检查命令出错一律 fail-closed 拒绝。本门禁不做存活探测、
# 不停服、无副作用：必须先于任何主机状态变更（env 增改/停服/切换）执行，
# 拒绝时 env/current/服务保持原状。
target_has_explicit_trial_source() {
  local target="$1"
  local route="$target/server/src/routes/workspaces.ts"
  local trial_entry="$target/server/src/routes/pro-trial.ts"
  local app_entry="$target/server/src/app.ts"
  [ -f "$route" ] || { echo "trial gate: $route missing; cannot prove creation semantics" >&2; return 1; }
  [ -f "$trial_entry" ] || { echo "trial gate: $trial_entry missing; target has no explicit trial entry" >&2; return 1; }
  [ -f "$app_entry" ] || { echo "trial gate: $app_entry missing; cannot prove trial entry is mounted" >&2; return 1; }
  local verdict=0
  grep -Eq 'workspace-commercial-source-required' "$route" || verdict=$?
  if [ "$verdict" -ge 2 ]; then
    echo "trial gate: grep failed (rc=$verdict) on $route; cannot prove creation semantics" >&2
    return 1
  fi
  if [ "$verdict" -eq 1 ]; then
    echo "trial gate: $route lacks the explicit closure contract (workspace-commercial-source-required)" >&2
    return 1
  fi
  verdict=0
  grep -Eq '(^|[^A-Za-z0-9_])createWorkspace[[:space:]]*\(' "$route" || verdict=$?
  if [ "$verdict" -ge 2 ]; then
    echo "trial gate: grep failed (rc=$verdict) on $route; cannot prove creation semantics" >&2
    return 1
  fi
  if [ "$verdict" -eq 0 ]; then
    echo "trial gate: $route still issues workspace provisioning calls from the public entry" >&2
    return 1
  fi
  verdict=0
  grep -Eq '(planKey|sourceKind|resourceSource)[[:space:]]*:[[:space:]]*["'"'"'`]trial["'"'"'`]' "$route" || verdict=$?
  if [ "$verdict" -ge 2 ]; then
    echo "trial gate: grep failed (rc=$verdict) on $route; cannot prove creation semantics" >&2
    return 1
  fi
  if [ "$verdict" -eq 0 ]; then
    echo "trial gate: $route carries a trial source literal" >&2
    return 1
  fi
  verdict=0
  grep -Eq 'pro_trial_configuration' "$trial_entry" || verdict=$?
  if [ "$verdict" -ge 2 ]; then
    echo "trial gate: grep failed (rc=$verdict) on $trial_entry; cannot prove trial entry semantics" >&2
    return 1
  fi
  if [ "$verdict" -eq 1 ]; then
    echo "trial gate: $trial_entry is not configuration-driven (pro_trial_configuration absent)" >&2
    return 1
  fi
  verdict=0
  grep -Eq 'createProTrialRoutes' "$app_entry" || verdict=$?
  if [ "$verdict" -ge 2 ]; then
    echo "trial gate: grep failed (rc=$verdict) on $app_entry; cannot prove trial entry is mounted" >&2
    return 1
  fi
  if [ "$verdict" -eq 1 ]; then
    echo "trial gate: $trial_entry exists but app.ts does not mount it" >&2
    return 1
  fi
  return 0
}

require_trial_source_compat() {
  if target_has_explicit_trial_source "$1"; then
    return 0
  fi
  echo "trial gate: refusing to activate $1 (would restore implicit trial creation)" >&2
  return 1
}

# LCA14 D2–D3 兼容下限：统一来源消费规则及转换终止协议必须一起在场。
# 只检查发布树，不读数据库。缺失即拒绝；禁止以旧 origin 恢复试用消费。
# 留存新增 schema/终止审计，不随代码回滚删除。首发若无兼容 previous，
# 健康失败保持当前安全版本/停写状态，不能自动启动不兼容版本。
require_allowance_source_compat() {
  local target="$1"
  local shared="$target/shared/src/ai-allowance.ts"
  local service="$target/server/src/ai-allowance/service.ts"
  local cycle="$target/server/src/ai-allowance/plan-cycle.ts"
  if [ -f "$shared" ] && [ -f "$service" ] && [ -f "$cycle" ] \
    && [ -f "$target/shared/sql/system/027-ai-trial-conversion-source.surql" ] \
    && [ -f "$target/shared/sql/workspace-template/047-ai-source-termination.surql" ] \
    && grep -q 'AI_ALLOWANCE_CONSUMABLE_SQL' "$shared" \
    && grep -q 'aiAllowancePlanPrefix' "$service" \
    && [ "$(grep -c 'WHERE.*AI_ALLOWANCE_CONSUMABLE_SQL' "$service")" -ge 2 ] \
    && grep -q 'plan-cycle-rules-v4' "$cycle" \
    && grep -q 'conversion.sourceId' "$cycle"; then
    return 0
  fi
  echo "allowance source gate: refusing to activate $target (missing LCA14 consumption/termination compatibility)" >&2
  return 1
}

is_terminal() {
  case "$1" in
    healthy|refused|failed|rolled-back|rollback-refused|rollback-failed|skipped-unchanged) return 0 ;;
    *) return 1 ;;
  esac
}

# 只替换这个 release 的状态文件；路径位于部署用户独占的 0700 目录。
# mktemp 初始 0600，内容完整后才发布。不要依赖调用方 umask 或旧 inode 的权限。
publish_state_file() (
  local dest=$1 tmp
  tmp=$(mktemp "${dest}.tmp.XXXXXXXX") || exit 1
  trap 'rm -f -- "$tmp"' EXIT
  command cat > "$tmp" && chmod 0644 "$tmp" && mv -f "$tmp" "$dest" || exit 1
  # 核对最终路径，不把日志、路径或文件内容带入错误输出。
  python3 -c '
import os, stat, sys
fd = os.open(sys.argv[1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
with os.fdopen(fd, "rb") as f:
    st = os.fstat(f.fileno())
    if not (stat.S_ISREG(st.st_mode) and stat.S_IMODE(st.st_mode) == 0o644
            and st.st_uid == os.geteuid() and st.st_nlink == 1):
        sys.exit(1)
    if len(sys.argv) == 3:
        expected = b"sha=" + sys.argv[2].encode("ascii")
        if [line.rstrip(b"\n") for line in f if line.startswith(b"sha=")] != [expected]:
            sys.exit(1)
' "$@" 2>/dev/null || { echo "origin release-state verification failed" >&2; exit 1; }
)

# 原子替换状态文件。只写状态、阶段、路径、批准号、进程号、时间与阶段标记，不写 env 值。
write_state() {
  require_owned_lock
  state=$1
  note=${2:-}
  note=${note//$'\n'/ }
  updated_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  echo "state: $state phase=$phase $note" >&2
  [ -n "$state_file" ] || return 0
  {
    echo "state=$state"
    echo "release_id=$release_id"
    echo "sha=$sha"
    echo "phase=$phase"
    echo "previous=$previous"
    echo "archive=$archive"
    echo "env_additions=$env_additions"
    echo "approval_ref=$approval_ref"
    echo "deployment_id=$deployment_id"
    echo "meeting_override=${meeting_override:-0}"
    echo "worker_pid=$worker_pid"
    echo "env_dirty=$env_dirty"
    echo "svc_touched=$svc_touched"
    echo "switched=$switched"
    echo "created_at=$created_at"
    echo "updated_at=$updated_at"
    echo "log=$log_file"
    echo "note=$note"
    echo "alert_note=$alert_note"
  } | publish_state_file "$state_file" "$sha" || return 1
  if is_terminal "$state" && [[ "$sha" =~ ^[0-9a-f]{40}$ ]]; then
    printf 'origin release-state verified: mode=0644 sha=%s\n' "$sha" >&2
  fi
}

finish_phase_timing() {
  [ -n "$timed_phase" ] || return 0
  printf 'timing: phase=%s elapsed_sec=%s\n' "$timed_phase" "$((SECONDS - phase_started_sec))" >&2
  timed_phase=""
}

# 进入新阶段：标记先落盘，再执行可能中断的动作。
set_phase() {
  finish_phase_timing
  phase=$1
  timed_phase=$phase
  phase_started_sec=$SECONDS
  write_state running "${2:-}"
}

# 加载某次激活的上下文；状态文件不存在返回 1。只读。
load_state() {
  local k v
  state_file="$state_dir/$1.state"
  [ -f "$state_file" ] || return 1
  release_id=$1
  state=""
  sha=""
  phase=""
  previous=""
  archive=""
  env_additions=""
  approval_ref=""
  deployment_id=""
  worker_pid=""
  env_dirty=0
  svc_touched=0
  switched=0
  meeting_override=0
  created_at=""
  updated_at=""
  log_file=""
  note=""
  while IFS='=' read -r k v; do
    case "$k" in
      state) state=$v ;;
      sha) sha=$v ;;
      phase) phase=$v ;;
      previous) previous=$v ;;
      archive) archive=$v ;;
      env_additions) env_additions=$v ;;
      approval_ref) approval_ref=$v ;;
      deployment_id) deployment_id=$v ;;
      meeting_override) meeting_override=$v ;;
      worker_pid) worker_pid=$v ;;
      env_dirty) env_dirty=$v ;;
      svc_touched) svc_touched=$v ;;
      switched) switched=$v ;;
      created_at) created_at=$v ;;
      updated_at) updated_at=$v ;;
      log) log_file=$v ;;
      note) note=$v ;;
    esac
  done < "$state_file"
  release="$root/releases/$release_id"
  env_backup="$env_dir/server.env.$release_id"
}

# 读取其它激活的单个字段（只读，不改变当前上下文）。
read_field() {
  local f="$state_dir/$1.state" v
  [ -f "$f" ] || return 0
  v=$(grep -m1 "^$2=" "$f" || true)
  printf '%s' "${v#*=}"
}

# 进程 cmdline 是否确为本激活的工作进程（nohup bash … --worker <release-id>）。
# A flattened ps command line is not proof of positional argv. Linux origin:
# only inspect the interpreter, script, mode and release, not later arguments.
# If observation fails, no worker may be reclaimed. No procfs => conservative busy.
activation_identity() {
  local pid=$1 id=$2 shell program arg1 arg2 comm
  [[ "$pid" =~ ^[1-9][0-9]*$ ]] || return 1
  comm=$(ps -o comm= -p "$pid" 2>/dev/null) || return 1
  case "${comm##*/}" in bash) ;; *) return 1 ;; esac
  {
    IFS= read -r -d '' shell && IFS= read -r -d '' program &&
      IFS= read -r -d '' arg1 && IFS= read -r -d '' arg2
  } 2>/dev/null < "/proc/$pid/cmdline" || return 1
  case "${shell##*/}" in bash) ;; *) return 1 ;; esac
  [[ "$program" = "$0" || "$program" = "/tmp/origin-release-$id.sh" ]] || return 1
  case "$arg1" in
    --worker) [ "$arg2" = "$id" ] && printf worker ;;
    --launch|--recover) [ "$arg2" = "$id" ] && printf controller ;;
    *) [ "$arg1" = "$id" ] && printf controller ;;
  esac
}

is_worker_pid() { [ "$(activation_identity "$1" "$2")" = worker ]; }
is_activation_controller() { [ "$(activation_identity "$1" "$2")" = controller ]; }

# A failed shell kill -0 might be EPERM, not ESRCH. Only positive proof of
# absence permits the stale path; errors including inaccessible PID -> busy.
pid_may_exist() {
  local pid=$1
  [[ "$pid" =~ ^[1-9][0-9]*$ ]] || return 0
  kill -0 "$pid" 2>/dev/null && return 0
  if python3 -c '
import os, sys
try: os.kill(int(sys.argv[1]), 0)
except ProcessLookupError: sys.exit(0)
except (OSError, OverflowError, ValueError): pass
sys.exit(1)
' "$pid" 2>/dev/null; then return 1; fi
  return 0
}

live_recorded_owner() {
  local pid rel
  IFS= read -r pid < "$lock_dir/pid" && IFS= read -r rel < "$lock_dir/release" &&
    [ "$rel" = "$1" ] && [[ "$pid" =~ ^[1-9][0-9]*$ ]] && pid_may_exist "$pid"
}

# 活跃性以锁为准：锁属于本激活，且持有者进程存活且确为该激活的 worker。
worker_alive() {
  local owner rel
  owner=$(cat "$lock_dir/pid" 2>/dev/null || true)
  rel=$(cat "$lock_dir/release" 2>/dev/null || true)
  [ -n "$owner" ] && [ "$rel" = "$release_id" ] && pid_may_exist "$owner" &&
    { is_worker_pid "$owner" "$release_id" || is_activation_controller "$owner" "$release_id"; }
}

# 对外状态：终态原样；非终态且工作进程存活时保持 running；否则为 interrupted（工作进程已消失）。
derived_state() {
  if is_terminal "$state" || worker_alive; then
    printf '%s' "$state"
  else
    printf '%s' interrupted
  fi
}

# 只读 unit 白名单字段（不读 journal，不回显 env）。
print_unit() {
  systemctl show -p ActiveState -p SubState -p MainPID -p ExecMainStatus -p Result -p NRestarts "$service" 2>/dev/null \
    | grep -E '^(ActiveState|SubState|MainPID|ExecMainStatus|Result|NRestarts)=' || echo "unit=unavailable"
}

print_status() {
  echo "state=$(derived_state)"
  echo "release_id=$release_id"
  echo "sha=$sha"
  echo "phase=$phase"
  echo "previous=$previous"
  echo "current=$(readlink "$root/current" 2>/dev/null || echo none)"
  echo "approval_ref=$approval_ref"
  echo "deployment_id=$deployment_id"
  echo "worker_pid=$worker_pid"
  echo "updated_at=$updated_at"
  echo "log=$log_file"
  echo "note=$note"
  print_unit
}

set_lock_owner() {
  local tmp="$lock_dir/.pid.$$"
  printf '%s\n' "$1" > "$tmp" && mv -fT -- "$tmp" "$lock_dir/pid"
}

# Fence live changes; ownership loss is not an ordinary deploy error: never enter
# EXIT/TERM rollback or settle against another activation's state, env or service.
require_owned_lock() {
  local owner rel
  if { IFS= read -r owner < "$lock_dir/pid" && IFS= read -r rel < "$lock_dir/release"; } 2>/dev/null &&
    [ "$owner" = "$$" ] && [ -n "${release_id:-}" ] && [ "$rel" = "$release_id" ]; then return 0; fi
  trap - EXIT TERM INT
  echo "busy: activation lock ownership lost; stopping without rollback" >&2
  exit 75
}

release_lock() {
  local owner
  owner=$(cat "$lock_dir/pid" 2>/dev/null || true)
  if [ "$owner" = "$$" ] && [ "$(cat "$lock_dir/release" 2>/dev/null)" = "$release_id" ]; then
    rm -rf "$lock_dir"
  fi
}

# Only the launcher transfers the lock. The detached child never writes pid.
adopt_worker_pid() {
  require_owned_lock
  set_lock_owner "$1" || exit 75
}

# acquire_lock <release-id> <owner-pid> [reclaim-id]：mkdir 互斥。
# 锁被存活进程持有 → 75；持有者已死且其激活未终态（且不是 reclaim-id）→ 76 并输出 interrupted=<id>；
# 其余为陈旧锁：先取得回收互斥 lock.reclaim（mkdir 原子，同一时刻只有一个回收者），在互斥内重新核验锁，
# 再把陈旧锁原子重命名到隔离名后删除副本并重建。回收互斥的持有者已死（回收中途被终止）时不自动删除，
# 返回 75 并要求运维核查；不存在自动豁免。
acquire_lock() {
  local owner other other_state reclaim="$state_dir/lock.reclaim" quarantine="$state_dir/lock.stale.$$"
  mkdir -p "$state_dir"
  chmod 700 "$state_dir"
  if mkdir "$lock_dir" 2>/dev/null; then
    printf '%s\n' "$1" > "$lock_dir/release" || return 75
    set_lock_owner "$2" || return 75
    return 0
  fi
  if ! mkdir "$reclaim" 2>/dev/null; then
    local rpid
    rpid=$(cat "$reclaim/pid" 2>/dev/null || true)
    if [ -n "$rpid" ] && pid_may_exist "$rpid"; then
      echo "busy: stale-lock reclaim is in progress (pid $rpid)" >&2
    elif [ -z "$rpid" ] && [ -z "$(find "$reclaim" -maxdepth 0 -mmin +1 2>/dev/null)" ]; then
      echo "busy: stale-lock reclaim is being claimed" >&2
    else
      echo "busy: stale-lock reclaim mutex $reclaim is held by pid ${rpid:-unknown}, which is gone; needs operator review (not removed)" >&2
    fi
    return 75
  fi
  printf '%s\n' "$$" > "$reclaim/pid" || return 75
  # 互斥内重新核验：锁可能已被释放（此时直接取得）或已被他人重建。
  if mkdir "$lock_dir" 2>/dev/null; then
    if ! printf '%s\n' "$1" > "$lock_dir/release" || ! set_lock_owner "$2"; then
      release_reclaim
      return 75
    fi
    release_reclaim
    return 0
  fi
  owner=$(cat "$lock_dir/pid" 2>/dev/null || true)
  other=$(cat "$lock_dir/release" 2>/dev/null || true)
  if [ -n "$owner" ] && pid_may_exist "$owner"; then
    # 持有者存活：先给「卡死且未改动主机」的激活一次自愈回收的机会（内部 fail-closed，
    # 条件不满足返回 1）。仅成功回收已确认的 worker 后，才按陈旧锁继续。
    if ! reclaim_stuck_activation "$other" "$owner" "$1"; then
      echo "busy: activation ${other:-unknown} is running (pid $owner)" >&2
      release_reclaim
      return 75
    fi
  fi
  if [ -z "$owner" ] && [ -z "$(find "$lock_dir" -maxdepth 0 -mmin +1 2>/dev/null)" ]; then
    echo "busy: activation lock is being claimed" >&2
    release_reclaim
    return 75
  fi
  if [ -n "$other" ] && [ "$other" != "${3:-}" ]; then
    other_state=$(read_field "$other" state)
    if [ -n "$other_state" ] && ! is_terminal "$other_state"; then
      # 登记进程退出前会把锁交给 worker；旧 pid 消失并不表示发布中断。
      if [ "$(cat "$lock_dir/pid" 2>/dev/null || true)" != "$owner" ]; then
        echo "busy: activation $other changed lock owner" >&2
        release_reclaim
        return 75
      fi
      echo "interrupted=$other"
      echo "activation $other was interrupted (worker gone); run --recover $other first" >&2
      release_reclaim
      return 76
    fi
  fi
  # 原子移出陈旧锁（重命名）后删除移出的副本：删除的对象不再占用活动锁路径。
  if mv "$lock_dir" "$quarantine" 2>/dev/null; then
    rm -rf "$quarantine"
  fi
  if mkdir "$lock_dir" 2>/dev/null; then
    if ! printf '%s\n' "$1" > "$lock_dir/release" || ! set_lock_owner "$2"; then
      release_reclaim
      return 75
    fi
    release_reclaim
    return 0
  fi
  echo "busy: lock was claimed concurrently" >&2
  release_reclaim
  return 75
}

# 递归列出 pid 的全部后代（pgrep -P），不含根 pid 本身。
descendants() {
  local child
  for child in $(pgrep -P "$1" 2>/dev/null); do
    echo "$child"
    descendants "$child"
  done
}

# 杀掉整棵进程树：先对全部成员发 TERM，最多等 15 秒，仍存活的发 KILL。
# 不按进程组杀：worker 的 pgid 可能与 launch/ssh 会话或本进程相同。
kill_tree() {
  local root_pid=$1 pids pid alive waited
  pids="$root_pid $(descendants "$root_pid")"
  for pid in $pids; do kill -TERM "$pid" 2>/dev/null || true; done
  waited=0
  while [ "$waited" -lt 150 ]; do
    alive=0
    for pid in $pids; do
      if kill -0 "$pid" 2>/dev/null; then alive=1; break; fi
    done
    [ "$alive" = 0 ] && return 0
    sleep 0.1
    waited=$((waited + 1))
  done
  for pid in $pids; do kill -KILL "$pid" 2>/dev/null || true; done
  return 0
}

# 把某激活的状态文件原子改成终态 failed：只重写 state/updated_at/note 三行，其余行原样保留；
# 不动 current、env、服务。
mark_failed_state() {
  local id=$1 msg=$2 f now
  f="$state_dir/$id.state"
  [ -f "$f" ] || return 0
  now=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  while IFS= read -r line; do
    case "$line" in
      state=*) echo "state=failed" ;;
      updated_at=*) echo "updated_at=$now" ;;
      note=*) echo "note=$msg" ;;
      *) echo "$line" ;;
    esac
  done < "$f" | publish_state_file "$f"
}

# reclaim_stuck_activation <other-id> <lock-owner-pid> <new-release-id>：
# 先按状态文件判断「卡死且未改动主机」：非终态、env_dirty/svc_touched/switched 全 0、
# updated_at 可解析且距今超过 ${ORIGIN_STUCK_AFTER_SEC:-1800} 秒。
# 只有可确认的 worker 才可走既有 watchdog；其它活 PID 一律保持 busy。
reclaim_stuck_activation() {
  local other=$1 owner=$2 want=$3 st ed sv sw up ph up_s now idle
  [ -n "$other" ] && [ "$other" != "$want" ] || return 1
  is_worker_pid "$owner" "$other" || return 1
  st=$(read_field "$other" state)
  [ -n "$st" ] && ! is_terminal "$st" || return 1
  ed=$(read_field "$other" env_dirty)
  sv=$(read_field "$other" svc_touched)
  sw=$(read_field "$other" switched)
  if [ "${ed:-0}" != 0 ] || [ "${sv:-0}" != 0 ] || [ "${sw:-0}" != 0 ]; then
    return 1
  fi
  up=$(read_field "$other" updated_at)
  ph=$(read_field "$other" phase)
  # GNU date -d 优先；BSD date（本机测试）用 -j -f 解析同一时间戳格式。解析失败视为不满足，不回收。
  up_s=$(date -u -d "$up" +%s 2>/dev/null || date -u -j -f "%Y-%m-%dT%H:%M:%SZ" "$up" +%s 2>/dev/null) || return 1
  now=$(date -u +%s)
  idle=$((now - up_s))
  [ "$idle" -gt "${ORIGIN_STUCK_AFTER_SEC:-1800}" ] || return 1
  kill_tree "$owner"
  if ! is_terminal "$(read_field "$other" state)"; then
    local why="worker stuck"
    mark_failed_state "$other" \
      "watchdog: ${why} in phase ${ph:-?} since ${up:-?}; no env/service change; superseded by $want"
  fi
  echo "reclaimed stuck activation $other (phase ${ph:-?}, idle ${idle}s, no host changes)" >&2
  return 0
}

# 回收互斥只由其持有者（pid 为本进程）释放；其余情况保持原样。
release_reclaim() {
  if [ "$(cat "$state_dir/lock.reclaim/pid" 2>/dev/null || true)" = "$$" ]; then
    rm -rf "$state_dir/lock.reclaim"
  fi
}

cleanup_old_releases() {
  # 只清理 CI 生成的旧发布与 env 备份，保留最近 $keep 个；手工发布目录不动。清理失败不影响已健康的结果。
  ls -1dt "$root"/releases/*-ci* 2>/dev/null | tail -n +"$((keep + 1))" | while read -r old; do
    [ "$(readlink -f "$root/current")" = "$old" ] || rm -rf "$old"
  done || true
  ls -1t "$env_dir"/server.env.*-ci* 2>/dev/null | tail -n +"$((keep + 1))" | xargs -r rm -f || true
}

alert_failed_release() {
  local run_id
  if [[ "$approval_ref" =~ ^deploy-production-([0-9]{1,20})$ ]]; then
    run_id=${BASH_REMATCH[1]}
  else
    return 0
  fi
  [[ "$release_id" = "${sha:0:7}-ci$run_id" && "$sha" =~ ^[0-9a-f]{40}$ ]] || return 0
  if ! timeout --kill-after=5s 45s "${ORIGIN_OPS_ALERT_BIN:-/usr/local/sbin/sck-ops-alert}" \
    --company-only --env-file "$env_file" --deploy-state-dir "$state_dir" --release "$run_id" "$sha" >/dev/null 2>&1; then
    echo "warning: production release ops alert could not be sent" >&2
  fi
}

# settle <terminal-state> <message> [alert-note]：清除暂存件（含密钥），记录终态并释放锁。
settle() {
  require_owned_lock
  finish_phase_timing
  settled=1
  stop_bridge
  echo "$2" >&2
  if [ -n "$archive" ]; then rm -f "$archive" || echo "warning: staged archive cleanup failed" >&2; fi
  if [ -n "$env_additions" ]; then rm -f "$env_additions" || echo "warning: staged env cleanup failed" >&2; fi
  case "$1" in
    failed) alert_note=${3:-release_failed} ;;
    rolled-back) alert_note=previous_restored ;;
  esac
  write_state "$1" "$2"
  release_lock
  if [ -n "$alert_note" ]; then alert_failed_release; fi
}

# 桥接进程以新发布目录（非 current）启动，端口与后台循环开关经进程环境覆盖（bun --env-file 不覆盖已有变量）。
# systemd-run 失败返回 2（保留仍在服务的正式 unit，中止发布）；桥接健康失败返回 1（新发布本身不可用）。
start_bridge() {
  set_phase bridge "starting $bridge_unit from $release on port $bridge_port"
  require_owned_lock
  sudo -n systemctl stop "$bridge_unit" >/dev/null 2>&1 || true
  sudo -n systemctl reset-failed "$bridge_unit" >/dev/null 2>&1 || true
  # 桥接输出落到本激活状态目录（不落 journald）：健康失败时无需读取主机日志即可回读启动输出，
  # 保住部署工具「不碰主机 journal」的零触碰不变量。每次激活先截断， activations 由锁串行。
  : >"$bridge_log"
  if ! sudo -n systemd-run --quiet --unit="$bridge_unit" --uid="$(id -un)" --gid="$(id -gn)" \
    --working-directory="$release" -p KillMode=mixed -p TimeoutStopSec=30 \
    -p "StandardOutput=append:$bridge_log" -p "StandardError=append:$bridge_log" \
    --setenv=HOME="$HOME" --setenv=PATH="$PATH" \
    --setenv=HOST=127.0.0.1 --setenv=PORT="$bridge_port" --setenv=SERVER_BACKGROUND_WORKERS=off \
    --setenv=MEETING_SFU_STATE_READONLY=1 \
    "$bun_bin" run --env-file="$env_file" "$release/server/src/index.ts"; then
    echo "bridge: systemd-run $bridge_unit failed; no replacement listener" >&2
    return 2
  fi
  bridge_up=1
  : >"$state_dir/bridge.active"
  if ! healthy "$bridge_health_url" "$bridge_health_cs" "$bridge_unit"; then
    record_bridge_failure
    echo "bridge: $bridge_unit did not become healthy on port $bridge_port" >&2
    dump_bridge_log
    stop_bridge
    return 1
  fi
  echo "bridge: $bridge_unit is serving $release_id on port $bridge_port"
}

# 同端口桥接：桥接与正式 unit 同绑主端口（reusePort），内核按流分发新连接。
# 返回 0=桥接在组健康（调用方进入同端口模式，正式健康检查须用 wait_identity）；
# 返回 3=同端口不可用（无 sha 载体 / 旧二进制无 reusePort / 分发组不成立），调用方回退 8081 旁路；
# 返回 1=新版本已监听端口后退出（启动步骤失败，换端口也一样），直接判失败；
# 返回 2=systemd-run 本身失败（不再尝试旁路，不冒险重启唯一监听者）。
start_bridge_sameport() {
  local sha
  sha=$(grep -o '"sha": *"[a-f0-9]\{40\}"' "$release/server/runtime-release.json" 2>/dev/null | grep -o '[a-f0-9]\{40\}' | head -1)
  if [ -z "$sha" ]; then
    echo "bridge: no sha in $release/server/runtime-release.json; falling back to port $bridge_port" >&2
    return 3
  fi
  set_phase bridge "starting $bridge_unit from $release on port $main_port (reusePort)"
  require_owned_lock
  sudo -n systemctl stop "$bridge_unit" >/dev/null 2>&1 || true
  sudo -n systemctl reset-failed "$bridge_unit" >/dev/null 2>&1 || true
  : >"$bridge_log"
  # 不覆盖 HOST：桥接与正式 unit 共用同一 env 文件，继承相同绑定地址才能进同一分发组。
  if ! sudo -n systemd-run --quiet --unit="$bridge_unit" --uid="$(id -un)" --gid="$(id -gn)" \
    --working-directory="$release" -p KillMode=mixed -p TimeoutStopSec=30 \
    -p "StandardOutput=append:$bridge_log" -p "StandardError=append:$bridge_log" \
    --setenv=HOME="$HOME" --setenv=PATH="$PATH" \
    --setenv=PORT="$main_port" --setenv=SERVER_BACKGROUND_WORKERS=off \
    --setenv=MEETING_SFU_STATE_READONLY=1 \
    "$bun_bin" run --env-file="$env_file" "$release/server/src/index.ts"; then
    echo "bridge: systemd-run $bridge_unit failed; no replacement listener" >&2
    return 2
  fi
  bridge_up=1
  sameport_sha=$sha
  # 分离恢复进程没有原来的内存状态。记录同端口交接身份，否则恢复可能把桥接的 200
  # 当作正式服务已就绪，并在流量只剩桥接时将它停止。
  printf '%s\n' "$sha" >"$state_dir/bridge.active"
  # 旧二进制无 reusePort 占用主端口时桥接 bind 失败即退出：unit 死亡立刻回退旁路，不空等窗口。
  local now deadline
  now=$(health_clock_cs) || { stop_bridge; return 3; }
  deadline=$((now + bridge_health_cs))
  while (( (deadline - now) > 0 )); do
    # 死亡判定看 ActiveState 而非 is-active：boot 期间 unit 处于 activating（is-active 非零），
    # 误判死亡会在每次正常激活都错走旁路。只有 failed/inactive 才算 bind 失败即退。
    local active_state
    active_state=$(sudo -n systemctl show "$bridge_unit" -p ActiveState --value 2>/dev/null || echo unknown)
    if [ "$active_state" = failed ] || [ "$active_state" = inactive ]; then
      if grep -qF '[server] listening' "$bridge_log" 2>/dev/null; then
        record_bridge_failure
        echo "bridge: $bridge_unit exited after it started listening; the release itself failed to start" >&2
        dump_bridge_log
        stop_bridge
        return 1
      fi
      # 旁路会清空 bridge.log，先把这次的输出留在发布日志里。
      dump_bridge_log
      echo "bridge: same-port unit $active_state before joining the group (main without reusePort?); falling back to port $bridge_port" >&2
      stop_bridge
      return 3
    fi
    if probe_identity_once "$health_url" "$(sudo -n systemctl show "$bridge_unit" -p MainPID --value 2>/dev/null)" "$sha"; then
      echo "bridge: $bridge_unit is serving $release_id on port $main_port (reusePort, sha ${sha:0:8})"
      sameport_mode=1
      return 0
    fi
    sleep 3
    now=$(health_clock_cs) || break
  done
  echo "bridge: same-port identity never observed; falling back to port $bridge_port" >&2
  dump_bridge_log
  stop_bridge
  return 3
}

# 公开日志可用的启动失败摘要：只含固定原因、退出码和已完成的启动步骤名。
# 错误原文可能带库名或数据，只写主机上的发布日志。须在 stop_bridge 之前调用。
record_bridge_failure() {
  local reason=timeout code step summary
  if unit_dead "$bridge_unit"; then reason=process-exited; fi
  code=$(sudo -n systemctl show "$bridge_unit" -p ExecMainStatus --value 2>/dev/null || true)
  [[ "$code" =~ ^[0-9]{1,3}$ ]] || code=unknown
  step=$(grep -F '[server] boot step' "$bridge_log" 2>/dev/null \
    | sed -nE 's/.*"?step"?: *"([a-z0-9-]{1,40})".*/\1/p' | tail -n 1 || true)
  summary="startup-failure: reason=$reason exit=$code last-completed-step=${step:-none}"
  echo "$summary" >&2
  if [ "$log_file" != "(foreground)" ]; then echo "$summary" >"${log_file}.startup" || true; fi
}

# 桥接健康失败时把 unit 状态与应用输出尾部写入发布日志：没有这一步，
# CI 只能看到「未健康」，无法区分迁移失败、启动崩溃与环境问题。
# 应用自身不打印 env/密钥；这里只读本激活状态目录下的桥接输出，不取 systemctl show 的 Environment。
dump_bridge_log() {
  echo "bridge: ---- begin $bridge_unit diagnostics ----" >&2
  sudo -n systemctl show "$bridge_unit" -p ActiveState -p SubState -p Result -p ExecMainStatus -p NRestarts 2>/dev/null \
    | sed 's/^/bridge: unit /' >&2 || echo "bridge: WARN systemctl show unavailable" >&2
  if [ -s "$bridge_log" ]; then
    tail -n 120 "$bridge_log" | sed 's/^/bridge: log /' >&2
  else
    echo "bridge: WARN $bridge_log missing or empty" >&2
  fi
  echo "bridge: ---- end $bridge_unit diagnostics ----" >&2
}

stop_bridge() {
  [ "${bridge_up:-0}" = 1 ] || return 0
  require_owned_lock
  echo "bridge: stopping $bridge_unit"
  if sudo -n systemctl stop "$bridge_unit" >/dev/null 2>&1; then
    require_owned_lock
    rm -f "$state_dir/bridge.active"
    bridge_up=0
  else
    echo "bridge: WARN failed to stop $bridge_unit; retaining marker" >&2
  fi
}

# 发布钩子只读预检：预检脚本存在且在 stdout 输出 pre-start: not-needed 才视为无需冻结写入；其余一律走停服执行。
hook_not_needed() {
  local check="$release/scripts/deploy/origin-pre-start-check.sh" out
  [ -f "$check" ] || return 1
  out=$(cd "$release" && ORIGIN_ENV_FILE="$env_file" bash "$check" 2>/dev/null) || return 1
  grep -qx 'pre-start: not-needed' <<<"$out"
}

# 主机是否已被本激活改动（服务被停/切换过，或 env 已写入）。
host_changed() {
  [ "$svc_touched" = 1 ] || [ "$switched" = 1 ] || [ "$env_dirty" = 1 ]
}

service_active() {
  [ "$(systemctl is-active "$service" 2>/dev/null || true)" = active ]
}

# 不让本激活的冻结（停服）留下长期停止的服务。env 仍含本激活的增改（env_dirty=1，恢复未完成）时绝不拉起：
# 服务不得以未恢复、可能已被拒绝的配置启动，保持停止态并由终态要求人工核查。
ensure_service_running() {
  if [ "$env_dirty" = 1 ]; then
    echo "service not started: server.env still carries this activation's additions" >&2
    return 0
  fi
  if [ "$svc_touched" = 1 ] && ! service_active; then
    require_owned_lock
    sudo -n systemctl start "$service" >/dev/null 2>&1 || true
  fi
}

# refuse_with_env_restore <reason>：门禁或 env 校验拒绝。env 已写入则先恢复备份；门禁拒绝时已在拉起服务前恢复 env
# 并拉回原服务（见 revival_after_refusal）。若服务仍不活跃则不能报告为 refused，以 failed 结束并要求人工核查。
refuse_with_env_restore() {
  if [ "$env_dirty" = 1 ]; then
    phase=env-restore
    restore_env
    env_dirty=0
  fi
  if [ "$svc_touched" = 1 ] && ! service_active; then
    settle failed "$1; $service is not active after the refusal; host needs a manual check"
    exit 1
  fi
  svc_touched=0
  settle refused "$1"
  exit 1
}

# abort_forward <reason>：转发路径失败。服务被停或已切换则回滚到登记的 previous；
# 否则只恢复已写入的 env，并以 failed 结束（主机未改动服务）。
abort_forward() {
  finish_phase_timing
  if [ "$svc_touched" = 1 ] || [ "$switched" = 1 ]; then
    rollback "$1"
  fi
  if [ "$env_dirty" = 1 ]; then
    phase=env-restore
    restore_env
    env_dirty=0
  fi
  settle failed "$1; no service change"
  exit 1
}

# rollback_refuse <reason>：自动回滚被门禁拒绝。回滚尚未切换 current，先恢复已写入的 env。
# 服务仍活跃 → rollback-refused（运行中的版本未变）；服务已被冻结停止 → rollback-failed，
# 回滚不拉起被拒目标，需人工决定（见 runbook「回滚被拒」）。
rollback_refuse() {
  if [ "$env_dirty" = 1 ]; then
    phase=env-restore-rollback
    restore_env
    env_dirty=0
  fi
  if [ "$svc_touched" = 1 ] && ! service_active; then
    settle rollback-failed "$1; $service is not active and was not restarted by rollback; host needs a manual decision"
  else
    svc_touched=0
    settle rollback-refused "$1"
  fi
  exit 1
}

# rollback <reason>：恢复登记的 previous（env 备份、current、服务）。总是以 exit 1 结束。
# 门禁先于任何状态变更执行：试用与分配来源门禁拒绝时 env/current/服务均未被触碰；
# 撤销门禁拒绝时门禁已自行拉回服务。
rollback() {
  require_owned_lock
  finish_phase_timing
  phase=rollback
  # 同端口桥接的去留按回滚目标的 reusePort 能力决定：目标支持则桥接留到回滚健康后
  # （settle 统一停），覆盖回滚重启全程零停机；目标无 reusePort（旧发布）则必须先停
  # 桥接让出主端口，否则目标进程永远无法 bind——回滚路径宁可有秒级窗口也不能卡死。
  # 能力判定看两件事：startup.ts 的 reusePort（同绑能力）与 health.ts 的 x-origin-pid
  # （身份化探测能力）——只有 sha 载体而无身份头的旧发布，wait_identity 永远无法证实，
  # 必须按无能力处理：停桥接让出主端口后裸健康检查（独占端口时无污染问题）。
  local rb_sha=""
  if [ "${sameport_mode:-0}" = 1 ] && [ -n "$previous" ] \
    && grep -q reusePort "$previous/server/src/startup.ts" 2>/dev/null \
    && grep -q x-origin-pid "$previous/server/src/routes/health.ts" 2>/dev/null; then
    rb_sha=$(grep -o '"sha": *"[a-f0-9]\{40\}"' "$previous/server/runtime-release.json" 2>/dev/null | grep -o '[a-f0-9]\{40\}' | head -1)
  fi
  if [ -z "$rb_sha" ]; then
    stop_bridge
  fi
  write_state running "rolling back to ${previous:-none}: $1"
  echo "release $release_id failed: $1; restoring ${previous:-none}" >&2
  # 服务未停、current 未切换（只有 env 增改已写入，例如 env-write 阶段被中断）：运行中的版本没有变化。
  # 只恢复 env，不做撤销冻结、不重启，也不因 previous 缺失或门禁拒绝而留下未切换却已改 env 的主机。
  if [ "$svc_touched" = 0 ] && [ "$switched" = 0 ]; then
    if [ "$env_dirty" = 1 ]; then
      phase=env-restore-rollback
      restore_env
      env_dirty=0
    fi
    settle failed "$1; no service change, env restored"
    exit 1
  fi
  if [ -z "$previous" ]; then
    rollback_refuse "automatic rollback refused: no previous release was recorded"
  fi
  if ! require_trial_source_compat "$previous"; then
    rollback_refuse "automatic rollback refused: $previous would restore implicit trial creation"
  fi
  if ! require_allowance_source_compat "$previous"; then
    rollback_refuse "automatic rollback refused: $previous is not allowance-source-compatible"
  fi
  svc_touched=1
  if ! require_revocation_compat "$previous" hold; then
    rollback_refuse "automatic rollback refused: $previous is not revocation-compatible"
  fi
  if [ "$env_dirty" = 1 ]; then
    phase=env-restore-rollback
    restore_env
    env_dirty=0
  fi
  phase=rollback-switch
  if ! point_to "$previous"; then
    settle rollback-failed "rollback failed: point_to $previous failed; aborting"
    exit 1
  fi
  require_owned_lock
  if ! sudo -n systemctl restart "$service"; then
    settle rollback-failed "rollback failed: restart $service failed; aborting"
    exit 1
  fi
  phase=rollback-health
  if [ -n "$rb_sha" ]; then
    if ! wait_identity "$health_url" main "$rb_sha" 24000 rollback-main; then
      settle rollback-failed "rollback failed: $previous did not become healthy (same-port identity)"
      exit 1
    fi
  elif ! healthy; then
    settle rollback-failed "rollback failed: $previous did not become healthy"
    exit 1
  fi
  settle rolled-back "restored $previous"
  exit 1
}

# abort_unsettled <why>：工作进程在终态前异常结束（未预期失败或信号）。
abort_unsettled() {
  require_owned_lock
  finish_phase_timing
  case "$phase" in
    env-restore)
      # 前向路径（门禁拒绝或中止后的 env 恢复）：恢复未完成则服务保持停止，以 failed 结束要求人工核查。
      ensure_service_running
      if [ "$env_dirty" = 1 ]; then
        settle failed "$1; env restore did not complete; $service left stopped; backup kept at $env_backup"
      else
        settle failed "$1; env restored"
      fi
      ;;
    env-restore-rollback)
      ensure_service_running
      if [ "$env_dirty" = 1 ]; then
        settle rollback-failed "$1; env restore did not complete; $service left stopped; backup kept at $env_backup"
      else
        settle rollback-failed "$1; env restored; rollback did not complete"
      fi
      ;;
    rollback*)
      ensure_service_running
      settle rollback-failed "$1; rollback did not complete in phase $phase"
      ;;
    *)
      if host_changed; then
        rollback "$1"
      fi
      settle failed "$1; no host change"
      ;;
  esac
  exit 1
}

on_exit() {
  local rc=$?
  trap - EXIT
  if [ "$settled" = 0 ]; then
    abort_unsettled "exited with status $rc in phase $phase"
  fi
  exit "$rc"
}

on_signal() {
  trap - EXIT
  if [ "$settled" = 0 ]; then
    abort_unsettled "received SIG$1 in phase $phase"
  fi
  exit 1
}

install_traps() {
  trap on_exit EXIT
  trap 'on_signal TERM' TERM
  trap 'on_signal INT' INT
}

# 逐行应用 env 增改：值精确为 UNSET 则删除该键；键名非法则恢复备份并拒绝。
apply_env_additions() {
  require_owned_lock
  local line key next
  if [ -z "$env_additions" ]; then
    return 0
  fi
  # 登记时已确认存在；执行前若丢失，不能当作「无增改」静默继续。
  if [ ! -f "$env_additions" ]; then
    refuse_with_env_restore "env additions file is missing"
  fi
  if [ ! -s "$env_additions" ]; then
    return 0
  fi
  while IFS= read -r line; do
    key=${line%%=*}
    if ! [[ "$key" =~ ^[A-Z][A-Z0-9_]*$ ]]; then
      refuse_with_env_restore "invalid env key"
    fi
    next="$env_dir/server.env.next"
    if [ "${line#*=}" = "UNSET" ]; then
      (umask 077; grep -v "^${key}=" "$env_file" > "$next" || true)
      require_owned_lock
      cat "$next" > "$env_file"
      rm -f "$next"
      echo "env: unset $key"
    else
      (umask 077; { grep -v "^${key}=" "$env_file" || true; printf '%s\n' "$line"; } > "$next")
      require_owned_lock
      cat "$next" > "$env_file"
      rm -f "$next"
      echo "env: set $key"
    fi
  done < "$env_additions"
}

# rollback_preflight：转发激活在依赖安装之前核验登记的 previous 可被回滚（存在，且通过试用与分配来源门禁）。
# 纯静态检查：零服务变更、零 env 写入；任一不成立即以 refused 结束。
rollback_preflight() {
  if [ -z "$previous" ]; then
    settle refused "rollback preflight refused: no previous release recorded"
    exit 1
  fi
  if [ ! -d "$previous" ]; then
    settle refused "rollback preflight refused: previous release $previous is missing"
    exit 1
  fi
  if ! require_trial_source_compat "$previous"; then
    settle refused "rollback preflight refused: $previous would restore implicit trial creation"
    exit 1
  fi
  if ! require_allowance_source_compat "$previous"; then
    settle refused "rollback preflight refused: $previous is not allowance-source-compatible"
    exit 1
  fi
}

# rollback_revocation_precheck：previous 不含撤销过滤时，停服前的撤销计数非零或无法证明即拒绝。
# 检查器导入依赖包（surrealdb），因此在依赖安装之后、停服与 env 写入之前，于新发布目录中执行。
# 计数为零只表示允许继续，停服冻结之后的撤销复核仍然必需（排空窗口内的 in-flight 写入）。
rollback_revocation_precheck() {
  local server_dir="" verdict=0
  if target_has_revocation_filter "$previous"; then
    return 0
  fi
  if server_dir=$(find_revocation_checker_dir); then
    grant_revocations_present "$server_dir" || verdict=$?
  else
    verdict=2
  fi
  if [ "$verdict" -ne 0 ]; then
    settle refused "rollback preflight refused: previous $previous lacks revocation filtering and grant revocations are present or unprovable"
    exit 1
  fi
}

# 只输出 pnpm NDJSON 中可诊断的白名单字段。URL 仅取主机名和标准包名，
# 原始日志、异常正文及 registry 路径参数不进入 --log 或 CI。
report_dependency_install() {
  if ! command bun --no-env-file -e '
import { createInterface } from "node:readline";

const packageName = "(?:@[a-zA-Z0-9._-]+/)?[a-zA-Z0-9._-]+";
const packageId = new RegExp("^(" + packageName + "@[0-9][a-zA-Z0-9.+_-]*)(?:\\(|$)", "u");
const tarballPath = new RegExp("^/(" + packageName + ")/-/[a-zA-Z0-9._-]+\\.tgz$", "u");
const packagePath = new RegExp("^/(" + packageName + ")$", "u");
const safeCode = /^(?:ERR_PNPM_[A-Z0-9_]{1,60}|E[A-Z0-9_]{1,24})$/u;
const stages = new Set(["resolution_started", "resolution_done", "importing_started", "importing_done"]);
const pending = new Set();
const startedAt = performance.now();
const elapsedMs = () => Math.round(performance.now() - startedAt);
let stage = "starting-pnpm";
let lastPackage = "-";
let lastRetry = "-";
let sawPnpm = false;

for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  let event;
  try { event = JSON.parse(line); } catch { continue; }
  if (typeof event?.name !== "string" || !/^pnpm(?::|$)/u.test(event.name)) continue;
  sawPnpm = true;
  if (event.name === "pnpm:stage" && stages.has(event.stage)) {
    stage = event.stage;
    console.log("origin install: stage=" + stage + " elapsed_ms=" + elapsedMs());
  }
  const id = typeof event.packageId === "string" ? packageId.exec(event.packageId)?.[1] : undefined;
  if (id && event.name === "pnpm:fetching-progress") {
    pending.add(id);
    lastPackage = id;
  }
  if (id && event.name === "pnpm:progress") {
    if (event.status === "fetched" || event.status === "imported" || event.status === "found_in_store") pending.delete(id);
    lastPackage = id;
  }
  if (event.name === "pnpm:request-retry" && typeof event.url === "string") {
    try {
      const url = new URL(event.url);
      if (url.protocol !== "https:" && url.protocol !== "http:") continue;
      const name = tarballPath.exec(url.pathname)?.[1] ?? packagePath.exec(decodeURIComponent(url.pathname))?.[1] ?? "-";
      const attempt = Number.isSafeInteger(event.attempt) && event.attempt >= 1 ? event.attempt : "-";
      const code = typeof event.error?.code === "string" && safeCode.test(event.error.code) ? event.error.code : "-";
      lastRetry = "host=" + url.hostname + " package=" + name + " attempt=" + attempt + " code=" + code;
      console.log("origin install: retry " + lastRetry);
    } catch { /* 无法解析的 URL 不输出。 */ }
  }
  if (event.name === "pnpm" && event.level === "error" && typeof event.code === "string" && safeCode.test(event.code)) {
    console.log("origin install: error code=" + event.code);
  }
}

if (sawPnpm && stage === "starting-pnpm") stage = "pnpm-started";
if (stage === "importing_done") pending.clear();
console.log("origin install: summary stage=" + stage + " elapsed_ms=" + elapsedMs() + " last_package=" + lastPackage
  + " pending=" + ([...pending].slice(0, 8).join(",") || "-") + " pending_count=" + pending.size
  + " last_retry=" + lastRetry);
' 2>/dev/null; then
    # 诊断进程不可用时仍继续排空管道，让安装退出码决定发布结果。
    echo "origin install: diagnostics unavailable" >&2
    cat >/dev/null
  fi
}

# 超时取证：pnpm/bunx 进程树、网络连接计数、原始 ndjson 尾行（去凭据）写进发布日志。
# 凭据清洗覆盖 user:pass@、token/auth/password/secret 键值；行宽截断防噪声淹没。
install_timeout_diagnostics() {
  local raw_log="$1" line n host conn_total
  echo "origin install: timeout-diagnostics begin"
  ps -eo pid,ppid,etime,args 2>/dev/null | grep -iE "pnpm|bunx" | grep -v grep | cut -c1-160 | head -15 \
    | while read -r line; do echo "origin install: proc $line"; done || true
  conn_total=$(ss -tn state established 2>/dev/null | tail -n +2 | wc -l 2>/dev/null | tr -d ' ' || echo 0)
  echo "origin install: net established_total=${conn_total:-0}"
  ss -tn state established 2>/dev/null | tail -n +2 | awk '{print $5}' | cut -d: -f1 | sort | uniq -c | sort -rn | head -5 \
    | while read -r n host; do echo "origin install: net peer=$host count=$n"; done || true
  if [ -f "$raw_log" ]; then
    # 仅 ndjson 行进入日志：非 JSON 的 stderr 碎片内容不可预知，不付印。
    # message 字段整体剥离（可能含 registry 完整 URL），user:pass@ 与 token/auth 键值另行清洗。
    grep '^{' "$raw_log" 2>/dev/null | tail -5 \
      | sed -E 's/"message":"[^"]*"/"message":"***"/g; s|//[^/@:]+:[^/@]+@|//***@|g; s/(token|auth|password|secret)[=:][^,&" ]+/\1=***/gi' \
      | cut -c1-200 | while read -r line; do echo "origin install: tail $line"; done || true
  fi
  echo "origin install: timeout-diagnostics end"
}

install_origin_dependencies() {
  # 单次 120s：正常 2-3s，依赖无变化时装满缓存也不过十几秒；600s 的时代曾卡满全程才发现。
  # 超时/失败后清理半成品（node_modules 链接树可能残缺）自动重试一次，仍失败才中止。
  local install_timeout=${ORIGIN_INSTALL_TIMEOUT_SEC:-120}
  local -a install_status=(0 0)
  local -a pnpm_args=(
    pnpm@10.32.1 install --filter=@surreal-ck/server... --fail-if-no-match
    --frozen-lockfile --prod --ignore-scripts --prefer-offline --config.confirmModulesPurge=false
    --reporter=ndjson
  )
  local store=${ORIGIN_PNPM_STORE_DIR:-}
  if [ -n "$store" ]; then
    [[ "$store" = /* ]] || store="$root/$store"
    pnpm_args+=("--store-dir=$store")
  fi

  echo "origin install: stage=starting-pnpm tool=pnpm@10.32.1 scope=@surreal-ck/server... cache=prefer-offline timeout_sec=$install_timeout"
  # 默认沿用发布用户的持久 pnpm store。整个安装（含 bunx 启动）共用一个截止时间。
  # timeout 不加 --foreground，信号覆盖 pnpm 与 bun 的整个进程组。
  local attempt install_rc raw_log
  for attempt in 1 2; do
    raw_log=$(mktemp)
    install_status=(0 0)
    (cd "$release" && timeout --kill-after=30 "$install_timeout"       bunx "${pnpm_args[@]}") 2>&1 | tee "$raw_log" | report_dependency_install || install_status=("${PIPESTATUS[@]}")
    install_rc=${install_status[0]}
    if [ "$install_rc" -eq 0 ]; then
      rm -f "$raw_log"
      [ "$attempt" = "2" ] && echo "origin install: retry succeeded"
      return 0
    fi
    if [ "$install_rc" -eq 124 ] || [ "$install_rc" -eq 137 ]; then
      install_timeout_diagnostics "$raw_log"
      if [ "$attempt" = "1" ]; then
        echo "origin install: timed out after ${install_timeout}s——清理半成品后重试一次"
      fi
    else
      echo "origin install: failed exit=$install_rc（attempt $attempt）"
      rm -f "$raw_log"
      # 非超时失败不重试——错误本身确定，重试只会拖慢发布。
      abort_forward "dependency install failed (exit $install_rc)"
    fi
    rm -f "$raw_log"
    if [ "$attempt" = "1" ]; then
      # 半成品清理：pnpm 的 node_modules 链接树在被打断时可能残缺，store 本身内容寻址不受影响。
      rm -rf "$release/node_modules"
      echo "origin install: retrying once after cleanup"
      continue
    fi
    abort_forward "dependency install timed out after ${install_timeout}s (retry exhausted)"
  done
}

# run_release：转发激活主流程，工作进程与前台入口共用。停服、切换、env 写入之前，
# 上传校验、解包、依赖安装与静态门禁已全部完成；每个可能中断的动作前标记已先落盘。

# 会议发布闸清点：输出严格消费——唯一合法整行 ^active_rooms=[0-9]+$ 与 ^active_p2p_rooms=[0-9]+$
# 才算对应证据；*_state=unknown、畸形行、缺行、重复行一律记为「未知」，绝不回退 0。
# 仅提取脱敏数量，设置全局变量 meeting_sfu_count 与 meeting_p2p_count（数字或 "未知"）。
meeting_gate_sample_counts() {
  local gate_script="$release/scripts/deploy/meeting-deploy-gate.sh" gate_output sfu_lines p2p_lines
  gate_output=$(ORIGIN_ENV_FILE="$env_file" bash "$gate_script" 2>/dev/null || printf 'sfu_state=unknown\np2p_state=unknown\ngate_state=unknown\n')
  meeting_sfu_count="未知"
  meeting_p2p_count="未知"
  if ! grep -q '^sfu_state=unknown$' <<<"$gate_output"; then
    sfu_lines=$(grep -cE '^active_rooms=[0-9]+$' <<<"$gate_output" || true)
    if [ "$sfu_lines" = "1" ]; then
      meeting_sfu_count=$(grep -oE '^active_rooms=[0-9]+$' <<<"$gate_output" | cut -d= -f2)
    fi
  fi
  if ! grep -q '^p2p_state=unknown$' <<<"$gate_output"; then
    p2p_lines=$(grep -cE '^active_p2p_rooms=[0-9]+$' <<<"$gate_output" || true)
    if [ "$p2p_lines" = "1" ]; then
      meeting_p2p_count=$(grep -oE '^active_p2p_rooms=[0-9]+$' <<<"$gate_output" | cut -d= -f2)
    fi
  fi
  if grep -q '^gate_state=unknown$' <<<"$gate_output" || [ "$meeting_sfu_count" = "未知" ] || [ "$meeting_p2p_count" = "未知" ]; then
    return 1
  fi
  return 0
}

# 提示模式（普通零停机 origin 发布）：只输出 SFU 与直连 P2P 数量（失败显示「未知」），不阻塞发布。
meeting_gate_report() {
  local label="$1"
  meeting_gate_sample_counts || true
  echo "meeting check (advisory) at $label: sfu=${meeting_sfu_count}, p2p=${meeting_p2p_count}"
}

# 闸拦阻的统一中止：恢复 env（若写过）；stop_bridge 参数要求在桥接已拉起时收干净。
meeting_gate_abort() {
  local note="$1" reason="$2" bridge_cleanup="${3:-no}"
  if [ "$bridge_cleanup" = yes ]; then
    stop_bridge
    bridge_up=0
  fi
  if [ "$env_dirty" = 1 ]; then
    phase=env-restore
    restore_env
    env_dirty=0
  fi
  settle failed "$note" "$reason"
  exit 1
}

# 严格闸检查（仅用于需要停服冻结写入的兼容/钩子路径）：SFU 或直连 P2P 有会或任一未知都中止；
# 传 bridge-cleanup=yes 时在中止前收干净桥接，正式服务未被触碰、current 不变。
meeting_gate_check() {
  local label="$1" bridge_cleanup="${2:-no}"
  if [ "${meeting_override:-0}" = "1" ]; then
    echo "meeting gate: overridden by dispatch input"
    return 0
  fi
  if ! meeting_gate_sample_counts; then
    meeting_gate_abort "meeting gate state unknown at $label (sfu=${meeting_sfu_count}, p2p=${meeting_p2p_count}); no service change" meeting_gate_unknown "$bridge_cleanup"
  fi
  if [ "$meeting_sfu_count" != "0" ] || [ "$meeting_p2p_count" != "0" ]; then
    meeting_gate_abort "meeting gate: active meeting(s) at $label (sfu=${meeting_sfu_count}, p2p=${meeting_p2p_count}); no service change; retry after meetings end or dispatch with meeting_override" meeting_gate_held "$bridge_cleanup"
  fi
  echo "meeting gate: clear at $label (sfu=0, p2p=0)"
}

run_release() {
  # 运行时产物指纹短路：将部署的 server 运行时产物与当前已激活发布逐字节等价时
  # 跳过激活——不重启、不写 env、不跑迁移/漂移预检。等价性论证：指纹集合覆盖
  # server/（运行时与迁移执行器）、shared/（共享类型与全部迁移 SQL）、deployer/、
  # 锁文件与清单、激活钩子、指纹工具自身及 env 增改内容；集合相同则迁移集合、
  # 漂移预检与静态门禁的输入、env 合并结果与上次激活完全一致，重跑产出不变。
  # 对外 runtime-version.json 由 web 构建期 emit、Cloudflare Pages 提供，不依赖
  # origin 激活，跳过不影响版本核对口径。active-fingerprint 只在 healthy 终态前
  # 写入：中断、回滚或手工切换后指纹缺失/失配即回退完整激活（宁可多重启不可错跳过）。
  set_phase fingerprint "comparing runtime artifact fingerprint"
  local bun_version="" fp_dir="" fp_tool="" new_fp="" active_fp="" active_rel="" current_rel=""
  fp_dir=$(mktemp -d "${TMPDIR:-/tmp}/origin-fp.XXXXXX" 2>/dev/null) || fp_dir=""
  if [ -n "$fp_dir" ] && command -v python3 >/dev/null 2>&1; then
    tar -xzf "$archive" -C "$fp_dir" scripts/deploy/origin-runtime-fingerprint.py 2>/dev/null || true
    fp_tool="$fp_dir/scripts/deploy/origin-runtime-fingerprint.py"
    # 主机运行时不在发布包内。读不到版本时不允许跳过，也不登记未知版本。
    if [ -f "$fp_tool" ] && bun_version=$("$bun_bin" --no-env-file --version 2>/dev/null); then
      new_fp=$(python3 "$fp_tool" --bun-version "$bun_version" --archive "$archive" --env-additions "$env_additions" 2>/dev/null) || new_fp=""
    fi
    rm -rf "$fp_dir"
  fi
  if [ -f "$state_dir/active-fingerprint" ]; then
    active_fp=$(awk 'NR==1{print $1}' "$state_dir/active-fingerprint" 2>/dev/null) || active_fp=""
    active_rel=$(awk 'NR==1{print $2}' "$state_dir/active-fingerprint" 2>/dev/null) || active_rel=""
  fi
  current_rel=$(basename "$(readlink -f "$root/current" 2>/dev/null)" 2>/dev/null) || current_rel=""
  # 给原进程 30 秒消化短暂 DB 重连；持续不健康时不跳过，完整激活仍是恢复手段之一。
  if [ -n "$new_fp" ] && [ -n "$active_fp" ] && [ "$new_fp" = "$active_fp" ] \
    && [ -n "$active_rel" ] && [ "$active_rel" = "$current_rel" ] && healthy "$health_url" 3000 \
    && bun_version_matches "$bun_version"; then
    echo "origin skipped: fingerprint unchanged $new_fp"
    settle skipped-unchanged "origin skipped: fingerprint unchanged $new_fp"
    exit 0
  fi

  set_phase unpack "unpacking staged archive"
  rm -rf "$release"
  mkdir -p "$release"
  if ! tar -xzf "$archive" -C "$release"; then
    abort_forward "archive unpack failed"
  fi
  rm -f "$archive"

  # 回滚前提预检：依赖安装、env 写入、停服之前核验登记的 previous 可被回滚。
  set_phase preflight "rollback preconditions for ${previous:-none}"
  rollback_preflight

  set_phase install "installing production dependencies"
  install_origin_dependencies

  # 撤销预检：安装之后、任何 env 写入与停服之前执行（检查器需要新发布的依赖）。
  set_phase preflight "revocation precheck for previous ${previous:-none}"
  rollback_revocation_precheck

  # 试用与分配来源门禁：纯静态、无副作用，先于 env 与服务的任何变更执行。
  set_phase gate "static trial and allowance source gates"
  if ! require_trial_source_compat "$release"; then
    settle refused "trial source gate refused $release"
    exit 1
  fi
  if ! require_allowance_source_compat "$release"; then
    settle refused "allowance source gate refused $release"
    exit 1
  fi

  # 环境变量：先备份，再逐行增改；env_dirty 在第一次写入前置位。
  set_phase env-backup "backing up server.env"
  mkdir -p "$env_dir"
  chmod 700 "$env_dir"
  if ! { cat "$env_file" > "$env_backup" && chmod 600 "$env_backup"; }; then
    abort_forward "server.env backup failed"
  fi
  env_dirty=1
  set_phase env-write "applying server.env additions"
  apply_env_additions
  if [ -n "$env_additions" ]; then rm -f "$env_additions"; fi

  # 功能配置门禁：在停服/切换前校验合并后的有效 server.env。脚本只输出功能标识与缺失键名，
  # 不输出任何配置值；主机持久密钥与发布链增改在同一个事实源上验收。
  set_phase gate "production feature configuration gate"
  if ! (cd "$release/server" && "$bun_bin" run --env-file="$env_file" src/config/validate-runtime-env.ts); then
    refuse_with_env_restore "feature configuration gate refused $release"
  fi

  # 会议发布闸第一查（仅兼容冻结分支）：目标缺少撤销过滤时会 systemctl stop 冻结写入，
  # 此时必须严格确认 SFU 与直连 P2P 均无进行中会议（或人工 meeting_override）；
  # 普通零停机发布不走停服冻结，不在此阻塞。
  if ! target_has_revocation_filter "$release"; then
    meeting_gate_check "pre-freeze checkpoint"
  fi

  # 撤销兼容门禁：可能停服冻结写入；拒绝时门禁已拉回服务，这里恢复 env 并以 refused 结束。
  svc_touched=1
  set_phase revocation "revocation compatibility gate for $release"
  if ! require_revocation_compat "$release"; then
    refuse_with_env_restore "revocation gate refused $release"
  fi

  # schema 漂移预检（ws_d286c8bca83d 事故：迁移 UPDATE 撞全行类型强制，三次发布在桥接
  # 600s 超时且日志无明细）。在迁移执行前扫描全部 SCHEMAFULL 表：缺带字面量 DEFAULT 的
  # 必填字段用 schema 自己的 DEFAULT 幂等回填（安全类）；其余人工类列出库/表/行数/字段后
  # 立即失败——此时服务未做任何切换，旧版本继续服务。旧发布无检查器时跳过（滚动兼容）。
  if [ -f "$release/server/src/db/schema-drift-cli.ts" ]; then
    set_phase drift-preflight "schema drift preflight before migrations"
    local drift_rc=0
    if [ "$log_file" = "(foreground)" ]; then
      (cd "$release/server" && "$bun_bin" run --env-file="$env_file" src/db/schema-drift-cli.ts --repair-safe) || drift_rc=$?
    else
      # 原文只留在主机；计数必须来自本次检查器，不能从不相干的 worker 输出中提取。
      (umask 077; cd "$release/server" && "$bun_bin" run --env-file="$env_file" src/db/schema-drift-cli.ts --repair-safe > "${log_file}.drift" 2>&1) || drift_rc=$?
      [ ! -f "${log_file}.drift" ] || cat "${log_file}.drift"
    fi
    if [ "$drift_rc" -ne 0 ]; then
      if [ "$env_dirty" = 1 ]; then
        phase=env-restore
        restore_env
        env_dirty=0
      fi
      settle failed "schema drift preflight failed (rc=$drift_rc); no service change, see drift-preflight output above" drift_preflight_failed
      exit 1
    fi
  fi

  # 发布钩子：只有通过全部门禁与 env 写入之后才停服执行；只读预检确认无需冻结时跳过停服。
  hook="$release/scripts/deploy/origin-pre-start.sh"
  local frozen_hook=0
  if [ -f "$hook" ] && ! hook_not_needed; then
    frozen_hook=1
  fi

  # 零停机桥接：仅当服务仍在运行（撤销门禁未冻结写入）且钩子无需冻结时启用。
  local main_health_cs=24000
  if [ "$bridge_enabled" = 1 ] && [ "$frozen_hook" = 0 ] && service_active; then
    local bridge_rc=0
    start_bridge_sameport || bridge_rc=$?
    if [ "$bridge_rc" -eq 3 ]; then
      bridge_rc=0
      start_bridge || bridge_rc=$?
    fi
    if [ "$bridge_rc" -ne 0 ]; then
      # 此分支只在正常旧 unit 尚活跃且没有冻结钩子时进入。没有确认接替者时，
      # 即使 systemd-run 命令本身失败，也不能继续 point_to / restart 唯一的监听者。
      if [ "$env_dirty" = 1 ]; then
        phase=env-restore
        restore_env
        env_dirty=0
      fi
      if [ "$bridge_rc" -eq 1 ]; then
        settle failed "bridge health check failed; $service kept serving ${previous:-the running release}; no service change" bridge_health_failed
      else
        # 使用现有部署告警白名单的 release_failed；状态的 note 区分启动与健康失败。
        settle failed "bridge launch failed; $service kept serving ${previous:-the running release}; no service change" release_failed
      fi
      exit 1
    fi
    main_health_cs=$bridge_health_cs
  fi


  # 会议发布闸第二查（切换临界点）：
  # - 若存在需停服的发布钩子（frozen_hook=1），严格要求 SFU 与直连 P2P 均为 0（未知阻塞，可人工越过）；
  # - 普通零停机发布（SO_REUSEPORT 桥接已健康）仅提示 SFU 与直连 P2P 数量，不阻断发布。
  if [ "$frozen_hook" = 1 ]; then
    if service_active; then
      meeting_gate_check "pre-switch checkpoint" yes
    fi
  else
    meeting_gate_report "pre-switch checkpoint"
  fi

  if [ "$frozen_hook" = 1 ]; then
    svc_touched=1
    set_phase hook "stopping $service for pre-start hook"
    echo "stopping $service for pre-start hook"
    require_owned_lock
    if ! sudo -n systemctl stop "$service"; then
      abort_forward "stop before pre-start hook failed"
    fi
    if ! (cd "$release" && ORIGIN_ENV_FILE="$env_file" bash "$hook"); then
      abort_forward "pre-start hook failed"
    fi
  fi

  switched=1
  svc_touched=1
  set_phase switch "switching ${previous:-none} -> $release"
  echo "switching ${previous:-none} -> $release"
  if ! point_to "$release"; then
    abort_forward "switching current to $release failed"
  fi
  require_owned_lock
  if ! sudo -n systemctl restart "$service"; then
    abort_forward "restart $service failed"
  fi
  set_phase health "probing health after restart"
  if [ "${sameport_mode:-0}" = 1 ]; then
    if ! wait_identity "$health_url" main "$sameport_sha" "$main_health_cs" main; then
      abort_forward "health check failed (same-port identity)"
    fi
  elif ! healthy "$health_url" "$main_health_cs"; then
    abort_forward "health check failed"
  fi
  set_phase verified "release $release_id is healthy"
  echo "release $release_id healthy"
  if [ "${bridge_up:-0}" = 1 ]; then
    # 给 Caddy 被动健康标记过期的时间，流量回到正式端口后再停桥接。
    sleep "$bridge_settle_sec"
    stop_bridge
  fi
  # 交接中途若又替换了运行时，下一次仍须完整激活。
  if [ -n "$new_fp" ] && bun_version_matches "$bun_version"; then
    local fp_tmp="$state_dir/active-fingerprint.tmp.$$"
    printf '%s %s\n' "$new_fp" "$(basename "$release")" > "$fp_tmp" && mv -f "$fp_tmp" "$state_dir/active-fingerprint"
  fi
  echo "origin activated: ${active_fp:-none}→${new_fp:-unknown}"
  cleanup_old_releases
  settle healthy "release $release_id healthy"
  exit 0
}

# 恢复只复核已登记 verified 的版本，不能因单次 DB 抖动回滚，也不能让桥接代答。
recheck_verified() {
  if [ "$sameport_mode" = 1 ]; then
    [[ "$sameport_sha" =~ ^[a-f0-9]{40}$ ]] || return 1
    [ -z "$sha" ] || [ "$sha" = "$sameport_sha" ] || return 1
    wait_identity "$health_url" main "$sameport_sha" "$bridge_health_cs" recovery-main
  else
    healthy
  fi
}

# recover_flow：--recover 后的工作进程。已验证健康且 current 指向本发布则复核后收敛为 healthy，
# 未改动主机则 failed，其余回滚到登记的 previous。
recover_flow() {
  # 被中断的工作进程可能留下桥接 unit；终态时一并停掉。
  if [ -f "$state_dir/bridge.active" ]; then
    bridge_up=1
    if [ -s "$state_dir/bridge.active" ]; then
      sameport_mode=1
      sameport_sha=$(cat "$state_dir/bridge.active") || sameport_sha=""
    elif [ "$phase" = verified ] && [ -n "$sha" ] \
      && grep -q x-origin-pid "$release/server/src/routes/health.ts" 2>/dev/null; then
      # 兼容升级前的空标记（也可能是旁路桥接）：能验身份时一律认正式进程。
      sameport_mode=1
      sameport_sha=$sha
    fi
  fi
  if ! host_changed; then
    settle failed "recovered: interrupted before any host change; nothing rolled back"
    exit 0
  fi
  if [ "$phase" = verified ] \
    && [ "$(readlink -f "$root/current" 2>/dev/null || true)" = "$(readlink -f "$release" 2>/dev/null || true)" ] \
    && recheck_verified; then
    settle healthy "recovered: $release_id was verified healthy before the interruption"
    exit 0
  fi
  rollback "recovery after interruption in phase $phase"
}

# ---------------------------------------------------------------------------
# 入口校验：任何失败都在登记、锁、停服之前以 exit 2 返回。env 值从不输出。
# ---------------------------------------------------------------------------
reject() {
  echo "rejected: $*" >&2
  exit 2
}

check_release_id() {
  if ! [[ "${1:-}" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || [ "${#1}" -gt 128 ]; then
    reject "release id must match ^[A-Za-z0-9][A-Za-z0-9._-]*$ (max 128)"
  fi
}

# env 增改文件的每一行都必须是 KEY=VALUE（KEY 为大写 ENV 名）。返回 0 表示存在坏行或无法判定。
env_lines_invalid() {
  local rc=0
  [ -s "$1" ] || return 1
  grep -Eqv '^[A-Z][A-Z0-9_]*=' "$1" || rc=$?
  if [ "$rc" -eq 1 ]; then
    return 1
  fi
  return 0
}

launch_main() {
  local id=${1:-} archive_in=${2:-} env_in=${3:-} sha_in=${4:-} approval_in=${5:-} deploy_in=${6:-} meeting_override_in=${7:-0}
  [ "$#" -ge 6 ] && [ "$#" -le 7 ] || reject "usage: --launch <release-id> <archive> <env-additions> <sha> <approval-ref> <deployment-id> [meeting-override]"
  [[ "$meeting_override_in" =~ ^[01]$ ]] || reject "meeting-override must be 0 or 1"
  check_release_id "$id"
  [[ "$sha_in" =~ ^[0-9a-f]{40}$ ]] || reject "sha must be a full lowercase commit SHA"
  [[ "$approval_in" =~ ^[A-Za-z0-9._:/#-]{4,120}$ ]] || reject "approval-ref is missing or malformed"
  [[ "$deploy_in" =~ ^[A-Za-z0-9._-]{1,64}$ ]] || reject "deployment-id is missing or malformed"
  [ "$archive_in" = "$staging_dir/surreal_ck-$id.tar.gz" ] || reject "archive is not the staged path for $id"
  [ "$env_in" = "$staging_dir/surreal_ck-env-$id" ] || reject "env additions is not the staged path for $id"

  # 已登记的激活（含 CI 重试）先于上传件校验判定：工作进程结束时会删除暂存件，
  # 重试必须报告既有结果，而不是因暂存件已被清理而拒绝。
  if [ -f "$state_dir/$id.state" ]; then
    load_state "$id"
    if [ "$sha" != "$sha_in" ] || [ "$approval_ref" != "$approval_in" ]; then
      reject "release $id is already registered with different parameters"
    fi
    if is_terminal "$state"; then
      # 终态重试：工作进程已结束并清理过暂存件，本次上传的副本无人使用，删除之（含密钥）。
      rm -f "$archive_in" "$env_in"
      echo "registered=$id state=$state"
      exit 0
    fi
    if worker_alive; then
      echo "registered=$id state=running"
      exit 0
    fi
    if live_recorded_owner "$id" 2>/dev/null; then echo "busy: live activation owner identity not confirmed" >&2; exit 75; fi
    echo "interrupted=$id"
    echo "activation $id was interrupted (worker gone); run --recover $id" >&2
    exit 76
  fi

  # 新登记：上传件与 env 增改在取锁、登记、停服之前全部校验。
  if ! [ -f "$archive_in" ] || [ -L "$archive_in" ]; then reject "staged archive is missing"; fi
  if ! [ -f "$env_in" ] || [ -L "$env_in" ]; then reject "staged env additions file is missing"; fi
  tar -tzf "$archive_in" >/dev/null 2>&1 || reject "staged archive is not a readable tar.gz"
  if env_lines_invalid "$env_in"; then reject "env additions contain a malformed line (values are not printed)"; fi

  acquire_lock "$id" "$$" || exit $?
  release_id=$id
  sha=$sha_in
  approval_ref=$approval_in
  deployment_id=$deploy_in
  archive=$archive_in
  env_additions=$env_in
  previous=$(current_target)
  created_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  release="$root/releases/$id"
  env_backup="$env_dir/server.env.$id"
  state_file="$state_dir/$id.state"
  log_file="$state_dir/$id.log"
  worker_pid=""
  env_dirty=0
  svc_touched=0
  switched=0
  settled=0
  meeting_override=$meeting_override_in
  phase=registered
  write_state running "registered by launch; detached worker starting"
  # 日志可能含工具输出，限制为本用户可读。
  : >> "$log_file"
  chmod 600 "$log_file"
  # 工作进程脱离 ssh 会话：stdio 全部指向日志文件，断线不会产生 SIGPIPE，nohup 忽略 SIGHUP。
  nohup bash "$0" --worker "$id" launch "$$" </dev/null >>"$log_file" 2>&1 &
  adopt_worker_pid "$!"
  echo "registered=$id state=running"
  exit 0
}

status_main() {
  check_release_id "${1:-}"
  if [ ! -f "$state_dir/$1.state" ]; then
    echo "state=absent"
    echo "release_id=$1"
    exit 0
  fi
  load_state "$1"
  print_status
  exit 0
}

# 只读：输出该激活日志的末尾 200 行（日志只含阶段记录与工具输出，env 值不写入）。
log_main() {
  check_release_id "${1:-}"
  [ -f "$state_dir/$1.state" ] || reject "no activation registered for $1"
  load_state "$1"
  echo "log=$log_file"
  if [ -f "$log_file" ]; then
    tail -n 200 "$log_file"
  fi
  exit 0
}

recover_main() {
  check_release_id "${1:-}"
  local id=$1
  [ -f "$state_dir/$id.state" ] || reject "no activation registered for $id"
  load_state "$id"
  if is_terminal "$state"; then
    reject "nothing to recover: $id is $state"
  fi
  if worker_alive; then
    echo "busy: $id is still running" >&2
    exit 75
  fi
  acquire_lock "$id" "$$" "$id" || exit $?
  worker_pid=""
  write_state running "recovery requested after interruption"
  nohup bash "$0" --worker "$id" recover "$$" </dev/null >>"$log_file" 2>&1 &
  adopt_worker_pid "$!"
  echo "recovery-started=$id"
  exit 0
}

# 工作进程入口（仅由 --launch/--recover 以 nohup 启动）。锁必须仍属于本激活；
# 锁持有者若是另一个存活进程则拒绝接管。
worker_main() {
  local id=${1:-} mode=${2:-launch} launcher=${3:-} owner rel
  check_release_id "$id"
  load_state "$id" || exit 1
  if is_terminal "$state"; then
    exit 0
  fi
  # No takeover in the child: a dead launcher before handoff leaves the
  # original interrupted registration for explicit --recover. Bound waiting.
  local attempt
  for ((attempt=0; attempt<100; attempt++)); do
    IFS= read -r rel < "$lock_dir/release" && [ "$rel" = "$id" ] || exit 75
    IFS= read -r owner < "$lock_dir/pid" || exit 75
    [ "$owner" != "$$" ] || break
    [ -n "$launcher" ] && [ "$owner" = "$launcher" ] || exit 75
    command sleep 0.05
  done
  require_owned_lock
  worker_pid=$$
  write_state running "worker started ($mode)"
  install_traps
  if [ "$mode" = recover ]; then
    recover_flow
  else
    run_release
  fi
  exit 0
}

# 前台执行（运维与测试用，CI 不使用）：与工作进程共用同一条激活流程，结果同样写入状态文件。
foreground_main() {
  local id=${1:-} archive_in=${2:-} env_in=${3:-}
  check_release_id "$id"
  [ -n "$archive_in" ] || reject "usage: <release-id> <archive> [env-additions-file]"
  [ -f "$archive_in" ] || reject "archive not found: $archive_in"
  if [ -f "$state_dir/$id.state" ]; then
    reject "release $id is already registered"
  fi
  acquire_lock "$id" "$$" || exit $?
  release_id=$id
  sha=""
  approval_ref="foreground"
  deployment_id="foreground"
  archive=$archive_in
  env_additions=$env_in
  previous=$(current_target)
  created_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  release="$root/releases/$id"
  env_backup="$env_dir/server.env.$id"
  state_file="$state_dir/$id.state"
  log_file="(foreground)"
  worker_pid=$$
  env_dirty=0
  svc_touched=0
  switched=0
  settled=0
  phase=registered
  write_state running "foreground activation"
  install_traps
  run_release
}

usage() {
  cat <<'EOF'
用法：
  origin-release.sh --launch <release-id> <archive> <env-additions> <sha> <approval-ref> <deployment-id>
  origin-release.sh --status <release-id>
  origin-release.sh --log <release-id>
  origin-release.sh --recover <release-id>
  origin-release.sh <release-id> <archive> [env-additions-file]
EOF
}

case "${1:-}" in
  --launch) shift; launch_main "$@" ;;
  --status) shift; status_main "${1:-}" ;;
  --public-log)
    shift
    check_release_id "${1:-}"
    load_state "$1"
    if [ -f "${log_file}.drift" ]; then
      LC_ALL=C grep -Ex 'drift-preflight: scanned databases=[0-9]{1,9} tables=[0-9]{1,9} drifted=[0-9]{1,9} auto-repairable=[0-9]{1,9} human=[0-9]{1,9} errors=[0-9]{1,9}' "${log_file}.drift" | tail -n 1 || true
    fi
    if [ -f "${log_file}.startup" ]; then
      LC_ALL=C grep -Ex 'startup-failure: reason=(process-exited|timeout) exit=([0-9]{1,3}|unknown) last-completed-step=[a-z0-9-]{1,40}' "${log_file}.startup" | tail -n 1 || true
    fi ;;
  --log) shift; log_main "${1:-}" ;;
  --recover) shift; recover_main "${1:-}" ;;
  --worker) shift; worker_main "$@" ;;
  -h|--help) usage ;;
  "") usage >&2; exit 2 ;;
  *) foreground_main "$@" ;;
esac
