#!/usr/bin/env bash
set -euo pipefail
binary=$1; output=$2; size=$3; width=$4; content_height=$5; mode=$6
offset=22; height=$((content_height+offset))
profile=$(mktemp -d "${RUNNER_TEMP:?}/activity-profile.XXXXXX")
mkdir -m 700 "$profile/runtime"
# Only this isolated screenshot fixture uses the official Ubuntu Openbox
# package. Start a real WM on this fresh Xvfb, never set fake active state.
pid=''; wm_pid=''
touch "$profile/app.log" "$profile/wm.log"
cleanup() {
  if [[ -n "$pid" ]]; then kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; fi
  if [[ -n "$wm_pid" ]]; then kill "$wm_pid" 2>/dev/null || true; wait "$wm_pid" 2>/dev/null || true; fi
  cp "$profile/app.log" "$output/${size}-${mode}.log"
  printf '\nIsolated window manager log:\n' >> "$output/${size}-${mode}.log"
  cat "$profile/wm.log" >> "$output/${size}-${mode}.log"
}
trap cleanup EXIT
fail() { echo "$*" >&2; cat "$profile/app.log" "$profile/wm.log" >&2; exit 1; }
env -i HOME="$profile" PATH="$PATH" DISPLAY="$DISPLAY" XAUTHORITY="$XAUTHORITY" \
  XDG_RUNTIME_DIR="$profile/runtime" LANG=C.UTF-8 openbox --sm-disable >> "$profile/wm.log" 2>&1 &
wm_pid=$!
openbox --version >> "$profile/app.log"
wm_window=''
for _ in $(seq 1 50); do
  kill -0 "$wm_pid" 2>/dev/null || fail 'Isolated Openbox exited'
  wm_window=$(xprop -root _NET_SUPPORTING_WM_CHECK 2>/dev/null | awk '/window id #/{print $NF}' || true)
  if [[ "$wm_window" =~ ^0x[0-9a-fA-F]+$ ]] && xprop -id "$wm_window" _NET_WM_NAME 2>/dev/null | grep -Fq 'Openbox'; then
    break
  fi
  wm_window=''
  sleep .1
done
[[ -n "$wm_window" ]] || fail 'Actual isolated Openbox EWMH identity missing'
xprop -root _NET_SUPPORTING_WM_CHECK >> "$profile/app.log"
xprop -id "$wm_window" _NET_WM_NAME >> "$profile/app.log"
args=()
if [[ "$mode" != direct ]]; then args+=(--parallel --visual-parallel); fi
if [[ "$mode" == first-chat ]]; then args+=(--first-chat); fi
env -i HOME="$profile" PATH="$PATH" DISPLAY="$DISPLAY" XAUTHORITY="$XAUTHORITY" \
  XDG_RUNTIME_DIR="$profile/runtime" LANG=C.UTF-8 GDK_BACKEND=x11 GDK_SCALE=1 GDK_DPI_SCALE=1 \
  GSETTINGS_BACKEND=memory GTK_USE_PORTAL=0 NO_AT_BRIDGE=1 RUST_LOG=nsh::input=debug "$binary" \
  --size "${width}x${content_height}" "${args[@]}" >> "$profile/app.log" 2>&1 &
pid=$!
window=''
for _ in $(seq 1 100); do
  kill -0 "$pid" 2>/dev/null || fail "Fixture exited"
  window=$(xdotool search --onlyvisible --all --pid "$pid" --name '^吉吉真实活动与在线群聊' 2>/dev/null | head -n1 || true)
  [[ -z "$window" ]] || break
  sleep .2
done
[[ -n "$window" ]] || fail "Native window missing"
[[ "$(xdotool getwindowpid "$window")" == "$pid" ]] || fail "Wrong process"
xdotool windowsize "$window" "$width" "$height"
for _ in $(seq 1 40); do
  geometry=$(xwininfo -id "$window" | awk '/Width:/{w=$2}/Height:/{h=$2} END{print w, h}')
  [[ "$geometry" != "$width $height" ]] || break
  sleep .2
done
[[ "$geometry" == "$width $height" ]] || fail "Wrong window geometry: $geometry"
xdotool windowraise "$window"
timeout 5s xdotool windowactivate --sync "$window" || fail 'Actual window manager activation failed'
[[ "$(xdotool getwindowfocus)" == "$window" ]] || fail 'Actual X11 window does not have input focus'
[[ "$(xdotool getactivewindow)" == "$window" ]] || fail 'Actual EWMH active window differs'
click() { xdotool mousemove --window "$window" "$1" "$2" click 1; }
key() {
  require_active
  printf 'Actual key request (active X11 focus): %s\n' "$1" >> "$profile/app.log"
  # A normal XTEST key on the already verified foreground window; do not
  # target a window with a possibly different synthetic event delivery.
  xdotool key --clearmodifiers "$1"
  printf 'Actual key command completed: %s\n' "$1" >> "$profile/app.log"
}
expect() {
  for _ in $(seq 1 100); do
    grep -Fq "$1" "$profile/app.log" && return
    kill -0 "$pid" || fail "Fixture exited"
    sleep .1
  done
  fail "Actual witness missing: $1"
}
require_active() {
  # Input focus is not the same thing as the app's real GTK lifecycle.
  # Do not synthesize active or dispatch a preference while inactive.
  for _ in $(seq 1 50); do
    local latest
    latest=$(grep '^chat-activity-fixture:lifecycle=' "$profile/app.log" | tail -1 || true)
    if [[ "$latest" == 'chat-activity-fixture:lifecycle=active' && "$(xdotool getwindowfocus)" == "$window" && "$(xdotool getactivewindow)" == "$window" ]]; then
      echo "Actual isolated foreground: $latest; X11 input focus and EWMH active window match" >> "$profile/app.log"
      xprop -root _NET_ACTIVE_WINDOW >> "$profile/app.log"
      xprop -id "$window" _NET_WM_STATE >> "$profile/app.log"
      return
    fi
    sleep .1
  done
  xprop -root _NET_ACTIVE_WINDOW _NET_SUPPORTING_WM_CHECK >> "$profile/app.log" 2>&1 || true
  xprop -id "$window" _NET_WM_STATE >> "$profile/app.log" 2>&1 || true
  fail 'Actual isolated GTK foreground was not confirmed; no preference/send was attempted while inactive'
}

current() {
  for _ in $(seq 1 100); do
    local latest
    latest=$(grep '^chat-activity-fixture:projection=' "$profile/app.log" | tail -1 || true)
    [[ "$latest" != *"$1"* ]] || return 0
    sleep .1
  done
  fail "Current projected state missing: $1"
}
settings_current() {
  local latest
  latest=$(grep '^chat-activity-fixture:settings=' "$profile/app.log" | tail -1 || true)
  [[ "$latest" == "chat-activity-fixture:settings=$1" ]] || fail "Actual connection settings state differs: expected=$1 observed=$latest"
  printf 'Actual connection settings verified: %s\n' "$1" >> "$profile/app.log"
}
group_current() {
  for _ in $(seq 1 100); do
    local latest
    latest=$(grep '^chat-activity-fixture:group=' "$profile/app.log" | tail -1 || true)
    [[ "$latest" != *"$1"* ]] || return 0
    sleep .1
  done
  fail "Current actor group receipt missing: $1"
}
capture() {
  xdotool mousemove --window "$window" 2 2
  sleep .7
  local png="$output/${size}-$1.png"
  require_active
  printf 'Actual active capture: %s\n' "$1" >> "$profile/app.log"
  import -silent -window "$window" "$png"
  [[ "$(identify -format '%w %h' "$png")" == "$width $height" ]] || fail "PNG geometry"
  for p in "0,0" "0,21" "$((width-1)),21"; do
    [[ "$(identify -format "%[hex:p{$p}]" "$png")" == FFE7A2* ]] || fail "Actual isolated marker missing"
  done
  [[ "$(identify -format "%[hex:p{$((width-5)),22}]" "$png")" != FFE7A2* ]] || fail "Content starts at wrong offset"
  if [[ "$mode" == first-chat ]]; then
    # The real existing narrow #1432 banner is a 63px full-width TINT strip.
    # Verify the actual two edges and first following row without modifying
    # the original capture.
    read -r first last <<< "$(identify -format '%[hex:p{0,22}] %[hex:p{0,84}]' "$png")"
    [[ "$first" == FFF6D3* && "$last" == FFF6D3* ]] || fail "First-chat explanation edge geometry changed"
    [[ "$(identify -format '%[hex:p{0,85}]' "$png")" != FFF6D3* ]] || fail "First-chat banner did not end at 63px"
  fi
  awk -v s="$(identify -format '%[fx:standard_deviation]' "$png")" 'BEGIN { exit !(s>0.02) }'
  python3 - "$output/manifest.jsonl" "$png" "$width" "$content_height" "$mode" <<'PY'
import hashlib,json,os,pathlib,sys
manifest,png,w,h,mode=sys.argv[1:]
b=pathlib.Path(png).read_bytes()
with open(manifest,'a') as fp:
    fp.write(json.dumps(dict(scene=pathlib.Path(png).stem,mode=mode,source=os.environ['SCREENSHOT_REVISION'],
      toolchain=os.environ['SCREENSHOT_TOOLCHAIN'],size=[int(w),int(h)+22],content=[int(w),int(h)],
      synthetic=True,production=False,contentRect=[0,22,int(w),int(h)],deviceScaleFactor=1,markerColorVerified=True,
      windowActiveVerified=True,
      firstChatBannerHeight=(63 if mode=='first-chat' else None),
      firstChatProfile=('first' if mode=='first-chat' else 'preclosed'),
      bytes=len(b),sha256=hashlib.sha256(b).hexdigest()),ensure_ascii=False)+'\n')
PY
}
case "$width" in
  1440) filter_y=171; unread_x=183; group_x=257; row_x=230; row_y=230; header_y=60; more_x=1392; input_x=700; input_y=803; send_x=1312; send_y=866 ;;
  1024) filter_y=158; unread_x=172; group_x=247; row_x=220; row_y=217; header_y=54; more_x=994; input_x=520; input_y=681; send_x=930; send_y=743 ;;
  360) filter_y=168; unread_x=105; group_x=178; row_x=140; row_y=230; header_y=53; more_x=335; input_x=120; input_y=726; send_x=275; send_y=776 ;;
  *) exit 1 ;;
esac
sleep 1
if [[ "$mode" == direct ]]; then
  expect 'chat-activity-fixture:direct=0:false:false'
  capture direct-before-details
  click "$more_x" "$header_y"
  sleep 1
  capture P01-preferences-off
  require_active
  # The actual off switch is a 36×22 gray rounded track. Derive its
  # position from the rendered pane, not from a pretend event or fixed row.
  switches() {
    python3 - "$1" "$width" "$height" <<'PY'
import collections,subprocess,sys
p,w,h=sys.argv[1:];w=int(w);h=int(h)
b=subprocess.check_output(['convert',p,'-depth','8','rgb:-'])
pixels={(x,y) for y in range(80,h-28) for x in range(max(0,w-320),w) if b[3*(y*w+x):3*(y*w+x)+3]==bytes((213,215,219))}
out=[]
while pixels:
    root=pixels.pop();q=[root];seen=[root]
    for x,y in q:
        for v in ((x+1,y),(x-1,y),(x,y+1),(x,y-1)):
            if v in pixels: pixels.remove(v);q.append(v);seen.append(v)
    xs=[p[0] for p in seen];ys=[p[1] for p in seen];x,y=min(xs),min(ys);ww,hh=max(xs)-x+1,max(ys)-y+1
    if 30<=ww<=38 and 18<=hh<=24 and len(seen)>150: out.append((y+hh//2,x+ww//2))
for y,x in sorted(out): print(x,y)
PY
  }
  mapfile -t points < <(switches "$output/${size}-P01-preferences-off.png")
  [[ "${#points[@]}" == 2 ]] || fail "Expected exactly two actual gray activity switches"
  read -r x y <<< "${points[0]}"; click "$x" "$y"
  expect 'chat-activity-fixture:direct=0:true:false'
  capture P01-pinned
  mapfile -t points < <(switches "$output/${size}-P01-pinned.png")
  [[ "${#points[@]}" == 1 ]] || fail "Pin did not change its actual switch"
  require_active
  read -r x y <<< "${points[0]}"; click "$x" "$y"
  expect 'chat-activity-fixture:direct=0:true:true'
  capture P01-muted-pinned
else
  expect 'chat-activity-fixture:group=false:1:None:0'
  current 'All:Ready:None:None:3:None'
  settings_current true
  if [[ "$mode" == parallel ]]; then
    capture W01-parallel-connection-settings
    # Real wheel gestures inside the modal show its opaque footer and controls.
    xdotool mousemove --window "$window" "$((width/2))" "$((height/2))"
    xdotool click --repeat 24 --delay 30 5
    sleep .6
    capture W01-parallel-connection-settings-footer
  fi
  key Escape
  sleep .8
  settings_current false
  if [[ "$mode" == first-chat ]]; then
    capture W01-first-chat-all
    click "$group_x" "$((filter_y+63))"
    current 'Group:Ready:None:None:1:None'
    capture W01-first-chat-group
    before=$(convert "$output/${size}-W01-first-chat-all.png" -crop "${width}x63+0+22" +repage -depth 8 rgb:- | sha256sum)
    after=$(convert "$output/${size}-W01-first-chat-group.png" -crop "${width}x63+0+22" +repage -depth 8 rgb:- | sha256sum)
    [[ "$before" == "$after" ]] || fail "Actual group filter altered the untouched first-chat explanation"
    ! grep -Fq 'chat-activity-fixture:unexpected-command' "$profile/app.log" || fail 'Unexpected action'
    exit 0
  fi
  capture W01-conversation-list
  # Do not count a still-open settings screenshot as the conversation list.
  # Compare the two complete, original images, never re-capture or crop.
  closed_diff=$(compare -metric AE "$output/${size}-W01-parallel-connection-settings-footer.png" "$output/${size}-W01-conversation-list.png" null: 2>&1 || true)
  python3 - "$closed_diff" <<'PYCLOSE'
import sys
assert float(sys.argv[1].split()[0])>0,('settings footer and closed list still identical',sys.argv[1])
PYCLOSE
  printf 'Actual settings-to-list changed pixels: %s\n' "$closed_diff" >> "$profile/app.log"
  require_active
  click "$unread_x" "$filter_y"
  current 'Unread:Ready:None:None:2:None'
  capture W01-unread
  click "$group_x" "$filter_y"
  current 'Group:Ready:None:None:1:None'
  capture W01-group
  click "$row_x" "$row_y"
  current 'Some((Group, false))'
  capture group-pending
  # The local Join is a real Handle request using a fixture-only keyboard
  # trigger; the actual dialog button is independently exercised by Headless.
  key F4
  expect 'chat-activity-fixture:group=false:2:None:0'
  capture group-joined-not-ready
  key F8
  expect 'chat-activity-fixture:group=true:3:None:0'
  current 'Some((Group, true))'
  capture group-ready
  click "$input_x" "$input_y"
  xdotool type --clearmodifiers 'group-ack'
  require_active
  click "$send_x" "$send_y"
  expect 'chat-activity-fixture:group=true:3:Some(Sending):0'
  capture group-queued
  key F9
  expect 'chat-activity-fixture:group=true:3:Some(Sending):1'
  capture group-partial-ack
  key F10
  expect 'chat-activity-fixture:group=true:3:Some(Sent):2'
  current 'Some((Group, true))'
  capture group-all-ack
  click "$input_x" "$input_y"
  xdotool type --clearmodifiers 'group-unconfirmed'
  require_active
  click "$send_x" "$send_y"
  group_current 'group=true:3:Some(Sending):0'
  key F7
  expect 'chat-activity-fixture:group=false:2:Some(Failed):0'
  current 'Some((Group, false))'
  capture group-dropped
  if [[ "$width" == 360 ]]; then click 31 "$header_y"; sleep .4; fi
  click "$unread_x" "$filter_y"
  key ctrl+1
  current 'Unread:Ready:Some(0):Some(0):0:'
  capture W01-unread-empty
  key ctrl+2
  current 'Unread:Ready:None:None:0:'
  capture W01-unread-unknown
  key ctrl+3
  current 'Unread:Failed:None:None:0:'
  capture W01-unread-failed
fi
! grep -Fq 'chat-activity-fixture:unexpected-command' "$profile/app.log" || fail 'Unexpected action'
