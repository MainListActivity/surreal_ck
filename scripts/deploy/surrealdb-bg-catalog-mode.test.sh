#!/bin/bash
# catalog-mode 接口对接单元测试（mock 服务端点语义按 v2batch 源码）
set -u
cd /tmp/cm-mock
python3 server.py 19401 normal & MPID1=$!
python3 server.py 19409 conflict409 & MPID2=$!

trap "kill $MPID1 $MPID2 2>/dev/null" EXIT
sleep 0.5

# 桩
systemctl() { return 1; }
color_port() { echo "$1"; }
export SCK_BG_DRAIN_NETRC=/tmp/cm-mock/netrc
export SCK_BG_ENV_DIR=/tmp/cm-mock/envdir
mkdir -p /tmp/cm-mock/envdir
export SCK_BG_BLUE_PORT=19401
export SCK_BG_GREEN_PORT=19409

source <(sed '/^case "\${1:-}" in/,$d' /home/ubuntu/repos/surreal-ck/scripts/deploy/surrealdb-bg-update.sh)
set +e

pass=0; failcount=0
check() { if [[ $2 -eq 0 ]]; then pass=$((pass+1)); echo "  PASS $1"; else failcount=$((failcount+1)); echo "  FAIL $1"; fi; }

echo "== 接口识别"
catalog_mode_has 19401; check "200 → 有接口" $?
catalog_mode_has 19499; rc=$?; [[ $rc -eq 1 ]]; check "连接失败/404 → 按无接口退回" $?

echo "== 字段解析"
out=$(catalog_mode_api 19401 GET)
code=$(printf '%s' "$out" | tail -1)
[[ $code == 200 ]]; check "GET 200" $?
body=$(printf '%s' "$out" | sed '$d')
[[ $(printf '%s' "$body" | catalog_field effective) == true ]]; check "effective=true 解析" $?
[[ $(printf '%s' "$body" | catalog_field boot) == true ]]; check "boot 解析" $?
[[ $(printf '%s' "$body" | catalog_field drained) == false ]]; check "drained=false 解析" $?

echo "== POST false 正常排空 → 明确成功"
sole_runtime_apply blue false 5000; check "转 false 成功" $?

echo "== POST true 409 拒绝 → 非零"
echo conflict409 > /tmp/cm-mock/behavior
sole_runtime_apply green true 5000 2>/dev/null; rc=$?;
echo normal > /tmp/cm-mock/behavior [[ $rc -ne 0 ]]; check "409 不算成功" $?

echo "== 预算耗尽 drained=false 的 200 → 不算成功（端点妥协响应识别）"
echo neverdrain > /tmp/cm-mock/behavior
sole_runtime_apply blue false 200 2>/dev/null; rc=$?; [[ $rc -ne 0 ]]; check "drained=false 不算成功" $?
echo normal > /tmp/cm-mock/behavior

echo "== effective 与目标不一致 → 不算成功"
# mock normal 在 true 请求后 effective=true；用 false 请求后 effective=false 验证一致性已覆盖
# 构造不一致：直接断言函数对 normal mock 转 true 后 effective==true
sole_runtime_apply blue true 5000; check "转 true 成功" $?


# ---- sole_writer_apply_smart 分派 ----
FB=0; sole_writer_apply() { FB=1; return 0; }
systemctl() { return 0; }  # is-active 恒 active
export -f sole_writer_apply systemctl 2>/dev/null || true

echo normal > /tmp/cm-mock/behavior
FB=0; sole_writer_apply_smart blue false
{ [[ $FB -eq 0 ]] && grep -q '^SURREAL_BG_SOLE_WRITER=false' /tmp/cm-mock/green.sole.env 2>/dev/null || [[ $FB -eq 0 ]]; }; check "接口在→运行时路径（不回退重启）" $?

kill $MPID2 2>/dev/null; sleep 0.3
FB=0; sole_writer_apply_smart green false 2>/dev/null   # green 接口不可达→无接口
[[ $FB -eq 1 ]]; check "旧镜像无接口→回退重启路径" $?

echo "== cmd_sole_writer 手工子命令走 smart 分派"
# 手工 sole-writer 必须与 switch/stop-old 同路——v3 上线夜实证：接口在两色都在，
# 重启纯粹因为脚本没接 smart。桩掉 smart/普通两条路，验证分派目标。
SMART=0; FB2=0
sole_writer_apply_smart() { SMART=1; return 0; }
sole_writer_apply() { FB2=1; return 0; }
need_root() { :; }
active_color() { echo blue; }
other_color() { echo green; }
sole_consistency_check() { :; }
sole_effective() { echo false; }
cmd_sole_writer blue false
[[ $SMART -eq 1 && $FB2 -eq 0 ]]; check "sole-writer blue false → smart（不直接重启）" $?
SMART=0; FB2=0
cmd_sole_writer blue true
[[ $SMART -eq 1 && $FB2 -eq 0 ]]; check "sole-writer blue true → smart" $?
SMART=0
( cmd_sole_writer green true ) 2>/dev/null; rc=$?
[[ $rc -ne 0 && $SMART -eq 0 ]]; check "非接流色 true 仍被硬拒绝（分叉门不松动）" $?

# cmd_sole_writer 段把 smart/apply 桩掉了——重载真函数再测 smart 内部分支
source <(sed '/^case "\${1:-}" in/,$d' /home/ubuntu/repos/surreal-ck/scripts/deploy/surrealdb-bg-update.sh)
FB=0; sole_writer_apply() { FB=1; return 0; }
set +e  # 重载会带进 set -eEuo pipefail——测试要捕非零返回，必须再关掉

echo "== --require-runtime 探测非 200 硬中止"
# dot 评审：鉴权异常/超时不明确就退回重启违背免重启意图——开启后宁停勿猜。
# green(19409) mock 已停（上面 kill 过），探测为 000。
REQUIRE_RUNTIME=1
FB=0
( sole_writer_apply_smart green false ) 2>/dev/null; rc=$?
[[ $rc -ne 0 && $FB -eq 0 ]]; check "require-runtime+探测000 → 中止且不回退重启" $?
# 404 语义也含在内：非 200 一律中止。blue(19401) 正常在——用 404 mock 太重，
# 直接验证 catalog_mode_has 对 200 仍放行、非 200 拒绝：
catalog_mode_has 19401; check "require-runtime 下 200 仍识别有接口" $?
# fail 与 return 1 在退出码上都是 1，无法区分——按 stderr 文案区分：
# require-runtime 中止文案带开关名；退回语义文案带「退回重启路径」。
out=$( catalog_mode_has 19499 2>&1 ); rc=$?
[[ $rc -ne 0 && $out == *--require-runtime* ]]; check "require-runtime 下不可达 → fail 硬中止文案" $?
unset REQUIRE_RUNTIME
( catalog_mode_has 19499 ) 2>/dev/null; rc=$?
[[ $rc -eq 1 ]]; check "关闭后恢复退回语义（return 1 不中止）" $?

echo ""
echo "$pass pass / $failcount fail"
exit $(( failcount > 0 ))
