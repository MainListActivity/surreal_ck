#!/usr/bin/env bash
# Real X11 actions against isolated native meeting UI, never a live actor.
set -euo pipefail
binary=$1; output=$2; prefix=$3; width=$4; content_height=$5; mode=$6
height=$((content_height + 22))
app_home="$(mktemp -d "$RUNNER_TEMP/meeting-preview-home.XXXXXX")"
mkdir -m 700 "$app_home/runtime"
env -i HOME="$app_home" PATH="$PATH" DISPLAY="$DISPLAY" XAUTHORITY="$XAUTHORITY" XDG_RUNTIME_DIR="$app_home/runtime" LANG=C.UTF-8 GDK_BACKEND=x11 GDK_SCALE=1 GDK_DPI_SCALE=1 GSETTINGS_BACKEND=memory GTK_USE_PORTAL=0 NO_AT_BRIDGE=1 "$binary" --size "${width}x${content_height}" > "$app_home/app.log" 2>&1 &
pid=$!
cleanup() { kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; }
trap cleanup EXIT
fail() { echo "$1 ($prefix)" >&2; cat "$app_home/app.log" >&2; exit 1; }
window=''
for _ in $(seq 1 100); do
  kill -0 "$pid" 2>/dev/null || fail 'Native fixture exited'
  window=$(xdotool search --onlyvisible --all --pid "$pid" --name '^吉吉会议' 2>/dev/null | head -n1 || true)
  [[ -n "$window" ]] && break
  sleep .2
done
test -n "$window" || fail 'Window missing'
test "$(xdotool getwindowpid "$window")" = "$pid"
xdotool windowsize "$window" "$width" "$height"
for _ in $(seq 1 40); do
  observed=$(xwininfo -id "$window" | awk '/Width:/{w=$2}/Height:/{h=$2} END{print w, h}')
  [[ "$observed" == "$width $height" ]] && break
  sleep .2
done
test "$observed" = "$width $height" || fail 'Window geometry differs'
xdotool windowfocus --sync "$window"
neutral() { xdotool mousemove --window "$window" 2 2; sleep .6; }
neutral
capture() {
  kill -0 "$pid" || fail 'Fixture exited during capture'
  import -silent -window "$window" "$1"
  test "$(identify -format '%w %h' "$1")" = "$width $height" || fail 'Wrong PNG size'
  read -r a b c d <<< "$(identify -format "%[hex:p{0,0}] %[hex:p{0,21}] %[hex:p{$((width-1)),21}] %[hex:p{$((width-5)),22}]" "$1")"
  for p in "$a" "$b" "$c"; do [[ "$p" == FFE7A2* ]] || fail 'Missing 22px marker'; done
  [[ "$d" != FFE7A2* ]] || fail 'Wrong marker extent'
}
expect_latest() {
  local key=$1 wanted=$2
  for _ in $(seq 1 50); do
    [[ "$(grep -F "meeting-fixture:$key=" "$app_home/app.log" | tail -n1 || true)" == "meeting-fixture:$key=$wanted" ]] && return
    kill -0 "$pid" || fail 'Fixture exited'
    sleep .1
  done
  fail "Missing actual witness $key=$wanted"
}
# Choose the actual solid-colored control bounding box, not a design
# coordinate or a mocked action. The requested rectangle constraints and
# later actual command/prejoin witnesses prevent hitting an unrelated tile.
locate() {
  local png=$1 color=$2 minw=$3 maxw=$4 minh=$5 maxh=$6
  local low=${7:-25} high=${8:-$height} pick=${9:-largest} format=${10:-center}
  convert "$png" -depth 8 rgb:"$app_home/pixels.rgb"
  python3 - "$app_home/pixels.rgb" "$width" "$height" "$color" "$minw" "$maxw" "$minh" "$maxh" "$low" "$high" "$pick" "$format" <<'PY'
import sys
from collections import deque
path,w,h,color,minw,maxw,minh,maxh,low,high,pick,fmt=sys.argv[1:]
w,h,minw,maxw,minh,maxh,low,high=map(int,(w,h,minw,maxw,minh,maxh,low,high))
data=open(path,'rb').read(); rgb=bytes.fromhex(color)
assert len(data)==w*h*3
points={i//3 for i in range(0,len(data),3) if data[i:i+3]==rgb}
boxes=[]
while points:
    p=points.pop(); todo=deque([p]); x0=x1=p%w; y0=y1=p//w
    while todo:
        p=todo.popleft(); x=p%w; y=p//w
        x0=min(x0,x); x1=max(x1,x); y0=min(y0,y); y1=max(y1,y)
        candidates=[]
        if x: candidates.append(p-1)
        if x<w-1: candidates.append(p+1)
        if y: candidates.append(p-w)
        if y<h-1: candidates.append(p+w)
        for n in candidates:
            if n in points: points.remove(n); todo.append(n)
    bw,bh=x1-x0+1,y1-y0+1
    if minw<=bw<=maxw and minh<=bh<=maxh and low<=y0 and y1<high:
        boxes.append((bw*bh,x0,y0,bw,bh))
assert boxes, (color,minw,maxw,minh,maxh,low,high,pick)
_,x,y,bw,bh=min(boxes,key=lambda b:(b[2],b[1],-b[0])) if pick=='top' else max(boxes)
if fmt=='bounds': print(x,y,bw,bh)
else: print(x+bw//2,y+bh//2)
PY
}
click_color() {
  local xy
  xy=$(locate "$@") || fail "Cannot locate real control $*"
  read -r x y <<< "$xy"
  xdotool mousemove --window "$window" "$x" "$y" click 1
  sleep .3
}
record() {
  local name=$1 state=$2
  local file="$output/$prefix-$name.png"
  neutral; capture "$file"
  python3 - "$file" "$output/manifest.jsonl" "$prefix-$name" "$width" "$content_height" "$state" "$mode" <<'PY'
import hashlib,json,os,sys
path,manifest,name,w,h,state,mode=sys.argv[1:]
w,h=int(w),int(h)
row={'scene':name,'file':os.path.basename(path),'sourceCommit':os.environ['SCREENSHOT_REVISION'],'toolchain':os.environ['SCREENSHOT_TOOLCHAIN'],'width':w,'height':h+22,'contentRect':{'x':0,'y':22,'width':w,'height':h},'deviceScaleFactor':1,'synthetic':True,'production':False,'feature':mode,'state':state,'sha256':hashlib.sha256(open(path,'rb').read()).hexdigest()}
with open(manifest,'a') as f: f.write(json.dumps(row,ensure_ascii=False)+'\n')
PY
}
if [[ "$mode" == off ]]; then
  record W02-web-only actual-existing-browser-route
  click_color "$output/$prefix-W02-web-only.png" ffda46 89 250 38 44
  for _ in $(seq 1 50); do grep -Fq 'meeting-fixture:web-route=1:synthetic-only' "$app_home/app.log" && break; sleep .1; done
  grep -Fq 'meeting-fixture:web-route=1:synthetic-only' "$app_home/app.log" || fail 'Web route callback missing'
  cp "$app_home/app.log" "$output/$prefix-witness.log"
  exit 0
fi
expect_latest active false
expect_latest commands 0
record W02-meeting real-scope-available-invitation
start="$output/$prefix-W02-meeting.png"
# Real modal opening from the neutral W02 scene, then actual preference
# selection and Escape. No local device detector is activated.
click_color "$start" ffda46 72 100 38 44
expect_latest prejoin 'Some(Create)'
expect_latest mic-choice false
record D08-prejoin actual-prejoin-camera-off-no-command
click_color "$output/$prefix-D08-prejoin.png" f5f6f8 150 410 38 44
expect_latest mic-choice true
record D08-toggled-devices actual-mic-entry-preference-only
expect_latest commands 0
xdotool key Escape
expect_latest prejoin None
expect_latest mic-choice false
record D08-after-close actual-escape-closed-no-command
# Preserve the exact same-run neutral W02 original and require AE=0.
compare -metric AE "$start" "$output/$prefix-D08-after-close.png" null: 2> "$app_home/ae" || true
echo "meeting-fixture:close-ae=$(cat "$app_home/ae")" >> "$app_home/app.log"
test "$(cat "$app_home/ae")" = 0 || fail 'D08 close changed underlying screen'
expect_latest commands 0
# Type actual invalid code into the current native input; no command or room.
click_color "$start" f4f5f7 120 720 38 44
xdotool type 123
expect_latest code-length '3:valid=false'
record W02-invalid-code actual-invalid-code
click_color "$output/$prefix-W02-invalid-code.png" ffeca1 50 60 38 44
expect_latest prejoin None
expect_latest commands 0
click_color "$output/$prefix-W02-invalid-code.png" f4f5f7 120 720 38 44
xdotool key ctrl+a BackSpace
expect_latest code-length '0:valid=false'
neutral
capture "$app_home/cleared.png"
# Scope-bound real prejoin; no stale request survives actual local scope switch.
click_color "$app_home/cleared.png" ffda46 72 100 38 44
expect_latest prejoin 'Some(Create)'
xdotool key F8
expect_latest prejoin None
expect_latest commands 0
record W02-scope-changed actual-scope-change-cancels-old-request
# Confirm through the actual dialog, then explicitly supply a synthetic
# authoritative room snapshot. No device activation or network occurs.
click_color "$output/$prefix-W02-scope-changed.png" ffda46 72 100 38 44
expect_latest prejoin 'Some(Create)'
expect_latest mic-choice false
neutral; capture "$app_home/confirm.png"
click_color "$app_home/confirm.png" ffda46 72 100 38 44
expect_latest prejoin None
expect_latest commands 1
expect_latest active false
record D09-awaiting-snapshot actual-command-without-authoritative-room
# Actual repeat pointer presses while the same scoped host reply is pending.
# Both controls are disabled; no second room request or fake room may occur.
click_color "$output/$prefix-D09-awaiting-snapshot.png" ffeca1 72 100 38 44
click_color "$output/$prefix-D09-awaiting-snapshot.png" ffeca1 50 60 38 44
expect_latest commands 1
expect_latest prejoin None
expect_latest active false
xdotool key F9
expect_latest active true
expect_latest edge Connecting
record D09-connecting synthetic-authoritative-room-actual-connecting-state
xdotool key F10
expect_latest edge 'Failed { retryable: true }'
record D09-failed synthetic-authoritative-room-actual-failed-state
# Real Retry inside the actual dark stage, never a fake keyboard command.
read -r stage_x stage_y stage_w stage_h <<< "$(locate "$output/$prefix-D09-failed.png" 222222 200 720 100 700 25 "$height" largest bounds)"
click_color "$output/$prefix-D09-failed.png" f5f6f8 80 110 38 44 "$stage_y" "$((stage_y + stage_h))" top
expect_latest commands 2
grep -Fq 'meeting-fixture:command=RetryEdge { member_id: "fixture-remote-member", join_id: "fixture-remote-join" }:synthetic-only' "$app_home/app.log" || fail 'Actual Retry command missing'
xdotool key F10
expect_latest edge Direct
record D09-direct synthetic-authoritative-room-actual-direct-state
xdotool key F10
expect_latest edge Relay
record D09-relay synthetic-authoritative-room-actual-relay-state
xdotool key F10
expect_latest edge Unknown
record D09-unknown synthetic-authoritative-room-actual-unknown-state
# Preserve the strict no-Join/no-unintended-device guard BEFORE explicit
# synthetic device control verification. One real Create and one Retry.
expect_latest commands 2
! grep -Fq 'meeting-fixture:command=SetDevice' "$app_home/app.log" || fail 'Unexpected device command before deliberate control test'
! grep -Fq 'meeting-fixture:command=Join' "$app_home/app.log" || fail 'Unexpected join command'
test "$(grep -Fc 'meeting-fixture:command=Create:synthetic-only' "$app_home/app.log")" = 1 || fail 'Create was not exactly once'
# Scroll actual content with a real mouse. On a small viewport this reveals
# the genuine host controls, without changing the room or draft.
xdotool mousemove --window "$window" "$((width / 2))" "$((height - 110))" click --repeat 6 5
sleep .5
record D09-controls-after-scroll actual-genuine-host-and-device-controls-after-scroll
controls="$output/$prefix-D09-controls-after-scroll.png"
# The first real wider neutral action above the device dock is End; verify
# its actual confirmation appears, then Escape without sending End.
click_color "$controls" f5f6f8 110 185 38 44 25 "$height" top
expect_latest end-confirm true
expect_latest commands 2
xdotool key Escape
expect_latest end-confirm false
expect_latest commands 2
neutral; capture "$app_home/after-end-cancel.png"
# Locate the neutral 44px Leave button, then select first dock control on
# the actual lower row: microphone. Sender applies synthetic receipts only.
read -r leave_x leave_y leave_w leave_h <<< "$(locate "$app_home/after-end-cancel.png" f5f6f8 80 95 38 44 25 "$height" top bounds)"
click_color "$app_home/after-end-cancel.png" f5f6f8 90 185 38 44 "$((leave_y + leave_h))" "$height" top
expect_latest commands 3
grep -Fq 'meeting-fixture:command=SetDevice { source: Mic, on: true }:synthetic-only' "$app_home/app.log" || fail 'Actual deliberate microphone-on UI command missing'
record D09-mic-synthetic-on real-microphone-control-synthetic-device-receipt
mic_on="$output/$prefix-D09-mic-synthetic-on.png"
read -r leave_x leave_y leave_w leave_h <<< "$(locate "$mic_on" f5f6f8 80 95 38 44 25 "$height" top bounds)"
click_color "$mic_on" f5f6f8 90 185 38 44 "$((leave_y + leave_h))" "$height" top
expect_latest commands 4
grep -Fq 'meeting-fixture:command=SetDevice { source: Mic, on: false }:synthetic-only' "$app_home/app.log" || fail 'Actual deliberate microphone-off UI command missing'
neutral; capture "$app_home/after-mic-off.png"
click_color "$app_home/after-mic-off.png" f5f6f8 80 95 38 44 25 "$height" top
expect_latest active false
expect_latest commands 5
grep -Fq 'meeting-fixture:command=Leave:synthetic-only' "$app_home/app.log" || fail 'Actual Leave command missing'
# Return to the genuine W02 top using actual input so its post-leave notice
# and subsequent unavailable route are captured, not a scrolled fragment.
xdotool mousemove --window "$window" "$((width / 2))" "$((height - 110))" click --repeat 8 4
sleep .5
record D09-left real-leave-action-synthetic-authoritative-left
xdotool key F7
expect_latest active false
record W02-unavailable actual-capability-unavailable-existing-web-fallback
expect_latest commands 5
# Exactly the two deliberate microphone fixture replies and one Retry/Leave.
# No extra Join, Create, End, or actual device/network path.
test "$(grep -Fc 'meeting-fixture:command=SetDevice' "$app_home/app.log")" = 2 || fail 'Unexpected device command count'
test "$(grep -Fc 'meeting-fixture:command=RetryEdge' "$app_home/app.log")" = 1 || fail 'Unexpected Retry count'
test "$(grep -Fc 'meeting-fixture:command=Leave:synthetic-only' "$app_home/app.log")" = 1 || fail 'Unexpected Leave count'
! grep -Fq 'meeting-fixture:command=End' "$app_home/app.log" || fail 'End was not canceled'
! grep -Fq 'meeting-fixture:command=Join' "$app_home/app.log" || fail 'Unexpected join command'
cp "$app_home/app.log" "$output/$prefix-witness.log"
