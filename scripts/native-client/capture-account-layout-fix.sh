#!/usr/bin/env bash
# Actual Linux native windows, real pointer gestures, explicitly synthetic data.
set -euo pipefail
binary=$1; output=$2; scene=$3; width=$4; height=$5; version=$6; revision=$7
profile=$(mktemp -d "${RUNNER_TEMP:?}/account-layout.XXXXXX")
mkdir -m 700 "$profile/runtime"
log="$profile/app.log"
pid=''
cleanup() {
  if [[ -n "$pid" ]]; then kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; fi
  cp "$log" "$output/$scene.log"
}
trap cleanup EXIT
fail() { echo "$*" >&2; cat "$log" >&2; exit 1; }
# Xvfb has -noreset; prove the starting pointer and use actual moves, not a
# postprocessed or chosen screenshot. The fixture window starts at 1100x760.
touch "$log"
xdotool mousemove 2 1097
read -r x y <<< "$(xdotool getmouselocation --shell | awk -F= '/^X=/{x=$2}/^Y=/{y=$2}END{print x,y}')"
[[ "$x $y" == '2 1097' ]] || fail 'Actual starting pointer unavailable'
env -i HOME="$profile" PATH="$PATH" DISPLAY="$DISPLAY" XAUTHORITY="$XAUTHORITY" LANG=C.UTF-8 \
  XDG_RUNTIME_DIR="$profile/runtime" GDK_BACKEND=x11 GDK_SCALE=1 GDK_DPI_SCALE=1 GSETTINGS_BACKEND=memory GTK_USE_PORTAL=0 NO_AT_BRIDGE=1 \
  "$binary" --account-visual-fixture > "$log" 2>&1 &
pid=$!
window=''
for _ in $(seq 1 100); do
  kill -0 "$pid" || fail 'Account fixture exited'
  window=$(xdotool search --onlyvisible --all --pid "$pid" --name '^吉吉账号面板' 2>/dev/null | head -1 || true)
  [[ -z "$window" ]] || break
  sleep .2
done
[[ -n "$window" && "$(xdotool getwindowpid "$window")" == "$pid" ]] || fail 'Actual account window missing'
xdotool windowfocus --sync "$window"
resize() {
  xdotool windowsize "$window" "$1" "$2"
  local geometry
  for _ in $(seq 1 40); do
    geometry=$(xwininfo -id "$window" | awk '/Width:/{w=$2}/Height:/{h=$2} END{print w, h}')
    [[ "$geometry" == "$1 $2" ]] && return
    sleep .2
  done
  fail "Actual window geometry differs: $geometry vs $1 $2"
}
latest() { grep -F "account-layout:bounds:$1:${2}x${3}:" "$log" | tail -1 | sed 's/.*://'; }
try_bounds() {
  local value
  for _ in $(seq 1 50); do
    value=$(latest "$1" "$2" "$3" || true)
    [[ -n "$value" ]] && { printf '%s\n' "$value"; return 0; }
    kill -0 "$pid" || fail 'Account fixture exited'
    sleep .2
  done
  return 1
}
await_bounds() { try_bounds "$1" "$2" "$3" || fail "Actual measured control missing: $1 ($2 x $3)"; }
inside() {
  python3 - "$1" "$2" "$3" "$4" <<'PY'
import sys
x,y,w,h=map(float,sys.argv[1].split(',')); W,H=map(int,sys.argv[2:4]); target=float(sys.argv[4])
sys.exit(0 if x>=-.5 and y>=-.5 and x+w<=W+.5 and y+h<=H+.5 and w>0 and h>=target else 1)
PY
}
click_bounds() {
  local coordinates cx cy
  coordinates=$(await_bounds "$1" "$2" "$3")
  inside "$coordinates" "$2" "$3" 1 || fail "Actual control is not fully within the window: $1 $coordinates"
  read -r cx cy <<< "$(python3 - "$coordinates" <<'PY'
import sys
x,y,w,h=map(float,sys.argv[1].split(',')); print(round(x+w/2),round(y+h/2))
PY
)"
  printf 'actual-pointer-click:%s:%s,%s\n' "$1" "$cx" "$cy" >> "$log"
  xdotool mousemove --window "$window" "$cx" "$cy" click 1
}
command_state() { grep '^account-layout:commands:' "$log" | tail -1; }
no_command() { [[ "$(command_state)" == 'account-layout:commands:0:0:0:0' ]] || fail 'Unexpected synthetic clearing or other action before confirmation'; }
# Actual outer-body wheel, away from the nested 150px workspace list.
body_wheel() {
  xdotool mousemove --window "$window" "$(($1-32))" 100 click --repeat 8 "$2"
  sleep 1
}
# An absolute bounding box inside the window alone is not evidence of a real
# accessible button: an ancestor can clip it. Scroll then physically click
# and demand the actual newly mounted confirmation control. Never invoke the
# clear action programmatically or click a partly outside control.
try_initial() {
  local w=$1 h=$2 prior current seen
  prior=$(await_bounds '清除当前账号全部本机记录' "$w" "$h") || fail 'Initial action geometry unavailable'
  body_wheel "$w" 5 || fail 'Actual initial body scroll failed'
  current=$(await_bounds '清除当前账号全部本机记录' "$w" "$h") || fail 'Scrolled initial action geometry unavailable'
  printf 'actual-initial-body-scroll:%sx%s:%s:%s\n' "$w" "$h" "$prior" "$current" >> "$log"
  no_command
  if ! inside "$current" "$w" "$h" 1; then
    printf 'initial-clear-outside-viewport:%sx%s:%s\n' "$w" "$h" "$current" >> "$log"
    return 1
  fi
  seen=$(grep -Fc "account-layout:bounds:确认永久清除:${w}x${h}:" "$log" || true)
  click_bounds '清除当前账号全部本机记录' "$w" "$h" || fail 'Actual initial pointer click failed'
  for _ in $(seq 1 50); do
    [[ "$(grep -Fc "account-layout:bounds:确认永久清除:${w}x${h}:" "$log" || true)" -gt "$seen" ]] && { no_command; return 0; }
    kill -0 "$pid" || fail 'Account fixture exited'
    sleep .2
  done
  printf 'initial-clear-click-did-not-open-confirmation:%sx%s\n' "$w" "$h" >> "$log"
  no_command
  return 1
}
cap() {
  local png=$1 origin ox oy mx my
  # Move outside the native window, then to the marker; exact X server readback.
  xdotool mousemove 2 1097; sleep .3
  origin="$(xwininfo -id "$window" | awk '/Absolute upper-left X:/{x=$4}/Absolute upper-left Y:/{y=$4}END{print x,y}')"
  read -r ox oy <<< "$origin"
  xdotool mousemove "$((ox+2))" "$((oy+2))"; sleep 1
  read -r mx my <<< "$(xdotool getmouselocation --shell | awk -F= '/^X=/{x=$2}/^Y=/{y=$2}END{print x,y}')"
  [[ "$mx $my" == "$((ox+2)) $((oy+2))" ]] || fail 'Screenshot pointer not at neutral marker'
  import -silent -window "$window" "$png"
  [[ "$(identify -format '%w %h' "$png")" == "$width $height" ]] || fail 'Real PNG geometry differs'
  [[ "$(identify -format '%[hex:p{0,0}]' "$png")" == FFE7A2* ]] || fail 'Actual synthetic marker missing'
}
# First attempt the actual target viewport, including Windows's real default
# 900x510. If the OLD entry itself is unreachable, retain that raw failure
# and explicitly distinguish a legitimate open-at-large-then-resize scene.
resize "$width" "$height"
await_bounds '清除当前账号全部本机记录' "$width" "$height" >/dev/null
entry_route='direct-target-viewport'
if [[ "$version" == before ]]; then cap "$output/$scene-entry.png"; fi
if ! try_initial "$width" "$height"; then
  [[ "$version" == before ]] || fail 'Repaired original clear entry does not open at the target viewport'
  cap "$output/$scene-entry-unreachable.png"
  entry_route='old-target-entry-unreachable-then-real-large-window-open'
  resize 1100 760
  try_initial 1100 760 || fail 'Could not physically open original confirmation even in a larger window'
  resize "$width" "$height"
fi
cancel=$(await_bounds '取消' "$width" "$height")
confirm=$(await_bounds '确认永久清除' "$width" "$height")
no_command
# The first pending-confirmation image is never replaced by a scrolled image.
cap "$output/$scene.png"
header_before=$(await_bounds '关闭账号面板' "$width" "$height")
body_wheel "$width" 5
header_down=$(await_bounds '关闭账号面板' "$width" "$height")
cancel_down=$(await_bounds '取消' "$width" "$height")
confirm_down=$(await_bounds '确认永久清除' "$width" "$height")
cap "$output/$scene-scrolled.png"
body_wheel "$width" 4
header_up=$(await_bounds '关闭账号面板' "$width" "$height")
cancel_up=$(await_bounds '取消' "$width" "$height")
confirm_up=$(await_bounds '确认永久清除' "$width" "$height")
cap "$output/$scene-scroll-up.png"
printf 'actual-body-header-bounds:%s:%s:%s\n' "$header_before" "$header_down" "$header_up" >> "$log"
no_command
body_moved=false
[[ "$header_before" == "$header_down" && "$header_down" == "$header_up" ]] || body_moved=true
old_attempted=false
if [[ "$version" == after ]]; then
  inside "$cancel" "$width" "$height" 44
  inside "$confirm" "$width" "$height" 44
  [[ "$cancel_down" == "$cancel" && "$cancel_up" == "$cancel" && "$confirm_down" == "$confirm" && "$confirm_up" == "$confirm" ]] || fail 'Fixed footer moved while scrolling account body'
  if [[ "$width $height" == '480 360' && "$body_moved" != true ]]; then fail 'Compact account body did not actually scroll'; fi
  # Physical cancel, await restoration of the original real control, then
  # physically reopen at the same target size and confirm ONE synthetic clear.
  seen=$(grep -Fc "account-layout:bounds:清除当前账号全部本机记录:${width}x${height}:" "$log" || true)
  click_bounds '取消' "$width" "$height"
  for _ in $(seq 1 50); do
    [[ "$(grep -Fc "account-layout:bounds:清除当前账号全部本机记录:${width}x${height}:" "$log" || true)" -gt "$seen" ]] && break
    sleep .2
  done
  [[ "$(grep -Fc "account-layout:bounds:清除当前账号全部本机记录:${width}x${height}:" "$log" || true)" -gt "$seen" ]] || fail 'Cancel did not restore initial real control'
  no_command
  try_initial "$width" "$height" || fail 'Repaired confirmation did not reopen at the same target viewport'
  click_bounds '确认永久清除' "$width" "$height"
else
  # Diagnose old reachability by a real pointer only if the old rectangle is
  # fully in the actual window after scrolling; a clipped control is never
  # clicked. The actor only counts synthetic intents, no deletion is possible.
  if inside "$confirm_up" "$width" "$height" 1; then
    old_attempted=true
  elif inside "$confirm_down" "$width" "$height" 1; then
    body_wheel "$width" 5
    actual=$(await_bounds '确认永久清除' "$width" "$height")
    inside "$actual" "$width" "$height" 1 && old_attempted=true
  fi
  if [[ "$old_attempted" == true ]]; then click_bounds '确认永久清除' "$width" "$height"; fi
fi
if [[ "$version" == after || "$old_attempted" == true ]]; then
  for _ in $(seq 1 50); do
    [[ "$(command_state)" == 'account-layout:commands:1:0:0:1' ]] && break
    sleep .2
  done
fi
clears=0
case "$(command_state)" in
  account-layout:commands:0:0:0:0) ;;
  account-layout:commands:1:0:0:1) clears=1 ;;
  *) fail 'Unexpected command, incorrect target or repeated synthetic clear' ;;
esac
if [[ "$version" == after && "$clears" != 1 ]]; then fail 'Expected one actual physical synthetic account confirmation'; fi
if [[ "$version" == before && "$old_attempted" == false && "$clears" != 0 ]]; then fail 'Old clipped control produced an unexpected clear'; fi
python3 - "$output" "$scene" "$width" "$height" "$version" "$revision" "$entry_route" "$cancel" "$confirm" "$cancel_down" "$confirm_down" "$cancel_up" "$confirm_up" "$body_moved" "$old_attempted" "$clears" "$window" "$pid" <<'PY'
import hashlib,json,pathlib,sys
root,scene,width,height,version,revision,entry,cancel,confirm,cd,fd,cu,fu,moved,attempted,clears,window,pid=sys.argv[1:]
root=pathlib.Path(root); width=int(width); height=int(height)
def frame(raw):
    x,y,w,h=map(float,raw.split(','))
    return {'x':x,'y':y,'width':w,'height':h,'fullyVisible': x>=-.5 and y>=-.5 and x+w<=width+.5 and y+h<=height+.5}
def file_record(p): return {'file':p.name,'sha256':hashlib.sha256(p.read_bytes()).hexdigest(),'bytes':p.stat().st_size}
row=dict(scene=scene,sourceCommit=revision,version=version,platform='Linux native NSH X11 isolated renderer', width=width,height=height,contentRect={'x':0,'y':0,'width':width,'height':height},deviceScaleFactor=1,synthetic=True,production=False,windowId=window,pid=int(pid),entryRoute=entry,cancel=frame(cancel),confirm=frame(confirm),scrolled=dict(**file_record(root/(scene+'-scrolled.png')),cancel=frame(cd),confirm=frame(fd)),scrollUp=dict(**file_record(root/(scene+'-scroll-up.png')),cancel=frame(cu),confirm=frame(fu)),bodyActuallyMoved=moved=='true',syntheticAccountClearCommands=int(clears),unexpectedCommands=0,**file_record(root/(scene+'.png')))
if version=='after': row.update(footerFixed=True,cancelIssuedNoCommand=True)
else:
    row.update(entry=file_record(root/(scene+'-entry.png')),oldPhysicalConfirmationAttempted=attempted=='true',baseline='original build-5 source with isolated caller and measurement only')
    if (root/(scene+'-entry-unreachable.png')).exists(): row['entryUnreachable']=file_record(root/(scene+'-entry-unreachable.png'))
with (root/'manifest.jsonl').open('a',encoding='utf-8') as stream:stream.write(json.dumps(row,ensure_ascii=False)+'\n')
PY
