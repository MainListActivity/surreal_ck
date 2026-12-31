#!/usr/bin/env bash
# Live native message/file/history pixels, explicit process/device timezone.
set -euo pipefail
binary=$1; output=$2; scene=$3; surface=$4; zone=$5; revision=$6; version=$7
width=1440; height=922
profile=$(mktemp -d "${RUNNER_TEMP:?}/time-layout.XXXXXX")
mkdir -m 700 "$profile/runtime"
log="$profile/app.log"; pid=''; touch "$log"
trap 'if [[ -n "$pid" ]]; then kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; fi; cp "$log" "$output/$scene.log"' EXIT
fail() { echo "$*" >&2; cat "$log" >&2; exit 1; }
flags=(); [[ "$surface" != main ]] || flags+=(--time-files)
TZ="$zone" date -d '2026-12-31 08:58:00Z' '+fixture-device-zone:%Y-%m-%d %H:%M %z' >> "$log"
xdotool mousemove 2 1097
env -i HOME="$profile" PATH="$PATH" DISPLAY="$DISPLAY" XAUTHORITY="$XAUTHORITY" TZ="$zone" LANG=C.UTF-8 \
  XDG_RUNTIME_DIR="$profile/runtime" GDK_BACKEND=x11 GDK_SCALE=1 GDK_DPI_SCALE=1 GSETTINGS_BACKEND=memory GTK_USE_PORTAL=0 NO_AT_BRIDGE=1 \
  "$binary" "${flags[@]}" >> "$log" 2>&1 &
pid=$!
window=''
for _ in $(seq 1 100); do
  kill -0 "$pid" || fail 'Time fixture exited'
  window=$(xdotool search --onlyvisible --all --pid "$pid" --name '^吉吉本地时间' 2>/dev/null | head -1 || true)
  [[ -z "$window" ]] || break
  sleep .2
done
[[ -n "$window" && "$(xdotool getwindowpid "$window")" == "$pid" ]] || fail 'Actual time window missing'
xdotool windowsize "$window" "$width" "$height"
for _ in $(seq 1 40); do
  geometry=$(xwininfo -id "$window" | awk '/Width:/{w=$2}/Height:/{h=$2} END{print w,h}')
  [[ "$geometry" == "$width $height" ]] && break
  sleep .2
done
[[ "$geometry" == "$width $height" ]] || fail 'Actual time window size differs'
xdotool windowfocus --sync "$window"
case "$surface" in
  message) expected='local-time-fixture:queries:0:0:0:0' ;;
  main) expected='local-time-fixture:queries:0:0:1:0' ;;
  side)
    xdotool mousemove --window "$window" 1392 60 click 1; sleep .6
    xdotool mousemove --window "$window" 1220 183 click 1
    expected='local-time-fixture:queries:0:1:0:0' ;;
  history)
    xdotool mousemove --window "$window" 1253 60 click 1; sleep .6
    xdotool mousemove --window "$window" 1290 182 click 1
    xdotool type --clearmodifiers zone
    expected='local-time-fixture:queries:1:0:0:0' ;;
  *) exit 1 ;;
esac
for _ in $(seq 1 50); do
  [[ "$(grep '^local-time-fixture:queries:' "$log" | tail -1 || true)" == "$expected" ]] && break
  sleep .2
done
[[ "$(grep '^local-time-fixture:queries:' "$log" | tail -1)" == "$expected" ]] || fail 'Expected scoped synthetic query witness not reached'
xdotool mousemove 2 1097; sleep .3
read -r ox oy <<< "$(xwininfo -id "$window" | awk '/Absolute upper-left X:/{x=$4}/Absolute upper-left Y:/{y=$4}END{print x,y}')"
xdotool mousemove "$((ox+2))" "$((oy+2))"; sleep 1
read -r x y <<< "$(xdotool getmouselocation --shell | awk -F= '/^X=/{x=$2}/^Y=/{y=$2}END{print x,y}')"
[[ "$x $y" == "$((ox+2)) $((oy+2))" ]] || fail 'Actual neutral pointer not reached'
png="$output/$scene.png"; import -silent -window "$window" "$png"
[[ "$(identify -format '%w %h' "$png")" == "$width $height" ]] || fail 'Actual PNG geometry differs'
read -r top edge corner <<< "$(identify -format '%[hex:p{0,0}] %[hex:p{0,21}] %[hex:p{1439,21}]' "$png")"
for color in "$top" "$edge" "$corner"; do [[ "$color" == FFE7A2* ]] || fail 'Synthetic marker missing'; done
python3 - "$output" "$scene" "$surface" "$zone" "$revision" "$version" "$expected" <<'PY'
import hashlib,json,pathlib,sys
root,scene,surface,zone,sha,version,witness=sys.argv[1:]; root=pathlib.Path(root); p=root/(scene+'.png')
row=dict(scene=scene,file=p.name,sourceCommit=sha,version=version,platform='Linux native NSH X11 isolated renderer',timezone=zone,instant='2026-12-31T08:58:00Z',width=1440,height=922,contentRect={'x':0,'y':22,'width':1440,'height':900},syntheticMarkerHeight=22,deviceScaleFactor=1,synthetic=True,production=False,queryWitness=witness,surface=surface,sha256=hashlib.sha256(p.read_bytes()).hexdigest(),bytes=p.stat().st_size)
with (root/'manifest.jsonl').open('a',encoding='utf-8') as f:f.write(json.dumps(row,ensure_ascii=False)+'\n')
PY
