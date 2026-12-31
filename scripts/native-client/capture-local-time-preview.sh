#!/usr/bin/env bash
# Live native message/file/history pixels, explicit process/device timezone.
set -euo pipefail
binary=$1; output=$2; scene=$3; surface=$4; zone=$5; revision=$6; version=$7
width=1440; height=922
profile=$(mktemp -d "${RUNNER_TEMP:?}/time-layout.XXXXXX")
mkdir -m 700 "$profile/runtime"
log="$profile/app.log"; pid=''; window=''; touch "$log"
trap 'if [[ -n "$pid" ]]; then kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; fi; cp "$log" "$output/$scene.log"' EXIT
fail() {
  printf 'time-capture-failure:%s:%s:%s:%s\n' "$version" "$zone" "$surface" "$*" >> "$log"
  # Preserve the actual failed frame (including current pointer position),
  # not a re-render or an image replacement under a passing filename.
  if [[ -n "$window" ]] && xwininfo -id "$window" >/dev/null 2>&1; then
    import -silent -window "$window" "$output/$scene-failed.png" || true
  fi
  echo "$*" >&2; cat "$log" >&2; exit 1
}
printf 'time-capture-scene:%s:%s:%s:%s\n' "$version" "$zone" "$surface" "$revision" >> "$log"
flags=(--time-visual-fixture); [[ "$surface" != main ]] || flags+=(--time-files)
TZ="$zone" date -d '2026-12-31 08:58:00Z' '+fixture-device-zone:%Y-%m-%d %H:%M %z' >> "$log"
xdotool mousemove 2 1097
env -i HOME="$profile" PATH="$PATH" DISPLAY="$DISPLAY" XAUTHORITY="$XAUTHORITY" TZ="$zone" LANG=C.UTF-8 \
  XDG_RUNTIME_DIR="$profile/runtime" GDK_BACKEND=x11 GDK_SCALE=1 GDK_DPI_SCALE=1 GSETTINGS_BACKEND=memory GTK_USE_PORTAL=0 NO_AT_BRIDGE=1 \
  "$binary" "${flags[@]}" >> "$log" 2>&1 &
pid=$!
for _ in $(seq 1 100); do
  kill -0 "$pid" || fail 'Time fixture exited'
  window=$(xdotool search --onlyvisible --all --pid "$pid" --name '^吉吉本地时间' 2>/dev/null | head -1 || true)
  [[ -z "$window" ]] || break
  sleep .2
done
[[ -n "$window" && "$(xdotool getwindowpid "$window")" == "$pid" ]] || fail 'Actual time window missing'
xdotool windowsize "$window" "$width" "$height"
for _ in $(seq 1 40); do
  geometry=$(xwininfo -id "$window" | awk '/Width:/{w=$2}/Height:/{h=$2}END{print w,h}')
  [[ "$geometry" == "$width $height" ]] && break
  sleep .2
done
[[ "$geometry" == "$width $height" ]] || fail 'Actual time window size differs'
xdotool windowfocus --sync "$window"
[[ "$(xdotool getwindowfocus)" == "$window" ]] || fail 'Actual focused window is not the synthetic time fixture'
printf 'time-capture-focused:%s:%s:%sx%s\n' "$pid" "$window" "$width" "$height" >> "$log"
origin() {
  xwininfo -id "$window" | awk '/Absolute upper-left X:/{x=$4}/Absolute upper-left Y:/{y=$4}END{print x,y}'
}
pointer() {
  xdotool getmouselocation --shell | awk -F= '/^X=/{x=$2}/^Y=/{y=$2}END{print x,y}'
}
settle_capture() {
  local ox oy x y geometry
  # The window can report its layout before its pixels reach the X11 backing
  # surface. Use the same fixed renderer settling / actual neutral-pointer
  # precondition that already passed for the initial message frame. There is
  # no pixel polling, repeated capture, click retry or choice of a good frame.
  xdotool mousemove 2 1097; sleep .3
  read -r ox oy <<< "$(origin)"
  xdotool mousemove "$((ox+2))" "$((oy+2))"; sleep 1
  read -r x y <<< "$(pointer)"
  [[ "$x $y" == "$((ox+2)) $((oy+2))" ]] || fail 'Actual neutral pointer not reached'
  [[ "$(xdotool getwindowfocus)" == "$window" ]] || fail 'Actual fixture focus changed before capture'
  geometry=$(xwininfo -id "$window" | awk '/Width:/{w=$2}/Height:/{h=$2}END{print w,h}')
  [[ "$geometry" == "$width $height" ]] || fail 'Actual window geometry changed before capture'
  printf 'time-capture-settled:%sx%s:origin=%s,%s:pointer=%s,%s\n' "$width" "$height" "$ox" "$oy" "$x" "$y" >> "$log"
}
capture_raw() {
  local png=$1 top edge corner color
  import -silent -window "$window" "$png"
  [[ "$(identify -format '%w %h' "$png")" == "$width $height" ]] || fail 'Actual PNG geometry differs'
  read -r top edge corner <<< "$(identify -format '%[hex:p{0,0}] %[hex:p{0,21}] %[hex:p{1439,21}]' "$png")"
  printf 'time-capture-marker:%s:%s:%s:%s\n' "${png##*/}" "$top" "$edge" "$corner" >> "$log"
  for color in "$top" "$edge" "$corner"; do [[ "$color" == FFE7A2* ]] || fail 'Synthetic marker missing'; done
}
await_bounds() {
  local label=$1 coordinates
  for _ in $(seq 1 50); do
    coordinates=$(grep -F "time-layout:bounds:$label:${width}x${height}:" "$log" | tail -1 | sed 's/.*://' || true)
    [[ -n "$coordinates" ]] && { printf '%s\n' "$coordinates"; return 0; }
    kill -0 "$pid" || fail 'Time fixture exited'
    sleep .2
  done
  fail "Actual measured control missing: $label"
}
click_control() {
  local label=$1 coordinates center cx cy ox oy mx my
  coordinates=$(await_bounds "$label") || fail "Cannot determine actual control: $label"
  center=$(python3 - "$coordinates" "$width" "$height" <<'PYBOUNDS'
import sys
x,y,w,h=map(float,sys.argv[1].split(','))
W,H=map(int,sys.argv[2:])
assert x>=0 and y>=0 and x+w<=W and y+h<=H and w>0 and h>0,(x,y,w,h,W,H)
print(round(x+w/2),round(y+h/2))
PYBOUNDS
) || fail "Actual control outside window: $label"
  read -r cx cy <<< "$center"
  read -r ox oy <<< "$(origin)"
  xdotool mousemove --window "$window" "$cx" "$cy"
  read -r mx my <<< "$(pointer)"
  [[ "$mx $my" == "$((ox+cx)) $((oy+cy))" ]] || fail "Actual click position unavailable: $label"
  [[ "$(xdotool getwindowfocus)" == "$window" ]] || fail "Actual fixture focus changed before click: $label"
  printf 'time-capture-real-click:%s:%s:%s,%s\n' "$label" "$coordinates" "$cx" "$cy" >> "$log"
  xdotool click 1
}
case "$surface" in
  message)
    await_bounds '查找聊天记录' >/dev/null
    expected='local-time-fixture:queries:0:0:0:0' ;;
  main) expected='local-time-fixture:queries:0:0:1:0' ;;
  side)
    await_bounds '会话详情' >/dev/null
    settle_capture
    capture_raw "$output/$scene-before-click.png"
    click_control '会话详情'
    await_bounds '会话文件' >/dev/null
    settle_capture
    capture_raw "$output/$scene-details-open.png"
    click_control '会话文件'
    expected='local-time-fixture:queries:0:1:0:0' ;;
  history)
    await_bounds '查找聊天记录' >/dev/null
    settle_capture
    capture_raw "$output/$scene-before-click.png"
    click_control '查找聊天记录'
    await_bounds '输入关键词' >/dev/null
    settle_capture
    capture_raw "$output/$scene-history-open.png"
    click_control '输入关键词'
    xdotool type --clearmodifiers zone
    printf 'time-capture-real-typed:zone\n' >> "$log"
    expected='local-time-fixture:queries:1:0:0:0' ;;
  *) exit 1 ;;
esac
for _ in $(seq 1 50); do
  [[ "$(grep '^local-time-fixture:queries:' "$log" | tail -1 || true)" == "$expected" ]] && break
  sleep .2
done
[[ "$(grep '^local-time-fixture:queries:' "$log" | tail -1 || true)" == "$expected" ]] || fail 'Expected scoped synthetic query witness not reached'
settle_capture
# Verify the exact count still holds after actual renderer settling.
[[ "$(grep '^local-time-fixture:queries:' "$log" | tail -1 || true)" == "$expected" ]] || fail 'Unexpected scoped synthetic query after render'
png="$output/$scene.png"; capture_raw "$png"
python3 - "$output" "$scene" "$surface" "$zone" "$revision" "$version" "$expected" <<'PY'
import hashlib,json,pathlib,sys
root,scene,surface,zone,sha,version,witness=sys.argv[1:]; root=pathlib.Path(root); p=root/(scene+'.png')
row=dict(scene=scene,file=p.name,sourceCommit=sha,version=version,platform='Linux native NSH X11 isolated renderer',timezone=zone,instant='2026-12-31T08:58:00Z',width=1440,height=922,contentRect={'x':0,'y':22,'width':1440,'height':900},syntheticMarkerHeight=22,deviceScaleFactor=1,synthetic=True,production=False,queryWitness=witness,surface=surface,sha256=hashlib.sha256(p.read_bytes()).hexdigest(),bytes=p.stat().st_size)
with (root/'manifest.jsonl').open('a',encoding='utf-8') as f:f.write(json.dumps(row,ensure_ascii=False)+'\n')
PY
