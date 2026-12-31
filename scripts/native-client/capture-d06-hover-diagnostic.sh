#!/usr/bin/env bash
# Intentional controlled pointer experiments, not a retry of the 21-scene gate.
# Only the independent synthetic member fixture is started.
set -euo pipefail
binary=$1; root=$2; scenario=$3
width=1440; height=922
mkdir -p "$root/$scenario"
out="$root/$scenario"
log="$out/experiment.log"
pid=''; window=''
cleanup() {
  if [[ -n "$pid" ]]; then kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; fi
}
trap cleanup EXIT
fail() { echo "$*" | tee -a "$log" >&2; if [[ -f "$out/app.log" ]]; then cat "$out/app.log" >&2; fi; exit 1; }
record() {
  local label=$1
  {
    printf 'stage=%s time=%s\n' "$label" "$(date -u +%Y-%m-%dT%H:%M:%S.%NZ)"
    xdotool getmouselocation --shell
    if [[ -n "$window" ]]; then
      xwininfo -id "$window" | grep -E 'Absolute upper-left|Width:|Height:'
    fi
  } >> "$log"
}
pointer() {
  xdotool getmouselocation --shell | awk -F= '/^X=/{x=$2}/^Y=/{y=$2} END{print x,y}'
}
origin() {
  xwininfo -id "$window" | awk '/Absolute upper-left X:/{x=$NF}/Absolute upper-left Y:/{y=$NF} END{print x,y}'
}
move_absolute() {
  local x=$1 y=$2; local got
  got=$(pointer)
  if [[ "$got" != "$x $y" ]]; then
    timeout 5s xdotool mousemove --sync "$x" "$y" || fail "Real pointer move failed: $x,$y"
  fi
  got=$(pointer)
  printf 'move-absolute requested=%s,%s observed=%s\n' "$x" "$y" "$got" >> "$log"
  [[ "$got" == "$x $y" ]] || fail "Actual pointer did not reach $x,$y (observed $got)"
}
outside_point() {
  local ox=$1 oy=$2 rx ry x y
  read -r rx ry <<< "$(xwininfo -root | awk '/Width:/{w=$2}/Height:/{h=$2} END{print w,h}')"
  for x in 2 "$((rx-3))"; do
    for y in 2 "$((ry-3))"; do
      if (( x < ox || x >= ox+width || y < oy || y >= oy+height )); then
        echo "$x $y"; return
      fi
    done
  done
  fail 'No actual point outside the fixture window'
}
launch() {
  local label=$1
  local home
  local flags=()
  [[ "$scenario" == default ]] || flags+=(--hover-diagnostic)
  home=$(mktemp -d "$RUNNER_TEMP/d06-hover-diagnostic.XXXXXX")
  mkdir -m 700 "$home/runtime"
  env -i HOME="$home" PATH="$PATH" DISPLAY="$DISPLAY" XAUTHORITY="$XAUTHORITY" \
    XDG_RUNTIME_DIR="$home/runtime" LANG=C.UTF-8 GDK_BACKEND=x11 GDK_SCALE=1 GDK_DPI_SCALE=1 \
    GSETTINGS_BACKEND=memory GTK_USE_PORTAL=0 NO_AT_BRIDGE=1 "$binary" \
    --size 1440x900 "${flags[@]}" >> "$out/$label.log" 2>&1 &
  pid=$!; window=''
  for _ in $(seq 1 100); do
    kill -0 "$pid" 2>/dev/null || fail "Fixture exited ($label)"
    window=$(xdotool search --onlyvisible --all --pid "$pid" --name '^吉吉成员弹层' 2>/dev/null | head -n 1 || true)
    [[ -z "$window" ]] || break
    sleep .2
  done
  [[ -n "$window" ]] || fail "Fixture window missing ($label)"
  [[ "$(xdotool getwindowpid "$window")" == "$pid" ]] || fail "Unexpected fixture PID ($label)"
  record "$label-mapped"
  xdotool windowsize "$window" "$width" "$height"
  local observed=''
  for _ in $(seq 1 40); do
    observed=$(xwininfo -id "$window" | awk '/Width:/{w=$2}/Height:/{h=$2} END{print w,h}')
    [[ "$observed" == "$width $height" ]] && break
    sleep .2
  done
  [[ "$observed" == "$width $height" ]] || fail 'Wrong actual window geometry'
  xdotool windowfocus --sync "$window"
  record "$label-sized-focused"
}
capture() {
  local label=$1 file="$out/$1.png" top left right
  record "capture-$label"
  import -silent -window "$window" "$file"
  [[ "$(identify -format '%w %h' "$file")" == "$width $height" ]] || fail "Wrong PNG size ($label)"
  read -r top left right <<< "$(identify -format "%[hex:p{0,0}] %[hex:p{0,21}] %[hex:p{$((width-1)),21}]" "$file")"
  for edge in "$top" "$left" "$right"; do [[ "$edge" == FFE7A2* ]] || fail "Missing 22px isolation marker ($label)"; done
}
wait_event() {
  local prefix=$1 from_line=$2
  for _ in $(seq 1 25); do
    tail -n "+$from_line" "$out/app.log" | grep -Fq "$prefix" && return
    sleep .2
  done
  fail "Actual pointer event missing: $prefix"
}
record 'xvfb-initial-before-any-app'
case "$scenario" in
  default)
    # Exercise the original unprepared Xvfb startup recipe once, with evidence.
    ;;
  initial-hover|initial-outside)
    # On the same fresh display, measure the real placement of a warm-up
    # fixture. The actual trial has a new process and independent HOME.
    launch geometry-probe
    read -r px py <<< "$(origin)"
    cleanup; pid=''; window=''
    record 'geometry-probe-disconnected'
    if [[ "$scenario" == initial-hover ]]; then
      move_absolute "$((px+720))" "$((py+744))"
    else
      read -r x y <<< "$(outside_point "$px" "$py")"
      move_absolute "$x" "$y"
    fi
    ;;
  *) fail 'Unknown controlled scenario' ;;
esac
record 'actual-prelaunch-pointer'
launch app
read -r ox oy <<< "$(origin)"
read -r sx sy <<< "$(pointer)"
if [[ "$scenario" == initial-hover ]]; then
  (( sx >= ox+402 && sx < ox+1122 && sy >= oy+713 && sy < oy+775 )) || fail 'Pre-positioned pointer not inside actual pending-card geometry'
elif [[ "$scenario" == initial-outside ]]; then
  (( sx < ox || sx >= ox+width || sy < oy || sy >= oy+height )) || fail 'Pre-positioned pointer not outside actual window'
fi
# Old original screenshot preparation is deliberately unchanged here (and
# still lives unmodified in the real 21-scene gate).
xdotool mousemove --window "$window" 2 2
record 'old-first-move'
sleep 1
capture old-initial
# Park at actual neutral space, then deliberately hover the pending card.
# The controlled real hover signature must occur independently of startup.
read -r ex ey <<< "$(outside_point "$ox" "$oy")"
move_absolute "$ex" "$ey"
sleep .3
record 'first-explicit-exit'
move_absolute "$((ox+2))" "$((oy+2))"
sleep .6
capture neutral-before-intentional-hover
line=$(( $(wc -l < "$out/app.log") + 1 ))
move_absolute "$((ox+720))" "$((oy+744))"
if [[ "$scenario" != default ]]; then
  wait_event 'd06-hover:event=enter pending=true' "$line"
fi
sleep 1
capture intentional-hover
line=$(( $(wc -l < "$out/app.log") + 1 ))
xdotool mousemove --window "$window" 2 2
record 'old-leave-move'
sleep 1
capture old-leave
# Whether old-leave actually reported an exit is evidence, not a setup bypass.
tail -n "+$line" "$out/app.log" | grep -F 'd06-hover:event=leave pending=true' >> "$log" || true
move_absolute "$ex" "$ey"
sleep .3
capture verified-outside
record 'verified-exit'
move_absolute "$((ox+2))" "$((oy+2))"
sleep .6
capture verified-neutral
sleep .5
capture verified-neutral-stable
# One actual modal open and close after the explicitly proven neutral baseline.
# No injected click or altered AE metric.
xdotool mousemove --window "$window" 720 248 click 1
for _ in $(seq 1 25); do
  grep -Fxq 'member-dialog-fixture:open=profile:example-member-0' "$out/app.log" && break
  sleep .2
done
grep -Fxq 'member-dialog-fixture:open=profile:example-member-0' "$out/app.log" || fail 'Actual profile opening missing'
move_absolute "$ex" "$ey"; sleep .3; move_absolute "$((ox+2))" "$((oy+2))"
sleep 1
capture verified-open
xdotool key Escape
move_absolute "$ex" "$ey"; sleep .3; move_absolute "$((ox+2))" "$((oy+2))"
sleep 1
capture verified-after-close
python3 - "$out" "$scenario" <<'PY'
import collections, hashlib, json, os, pathlib, subprocess, sys
root=pathlib.Path(sys.argv[1]); scenario=sys.argv[2]; w,h=1440,922
frames={p.stem:p for p in root.glob('*.png')}
raw={name:subprocess.check_output(['convert',str(path),'-alpha','off','-colorspace','sRGB','-depth','8','rgb:-']) for name,path in frames.items()}
assert all(len(b)==w*h*3 for b in raw.values())
def delta(a,b):
    left,right=raw[a],raw[b]; changed=[]; colors=collections.Counter()
    for i in range(0,len(left),3):
        if left[i:i+3]!=right[i:i+3]:
            j=i//3; changed.append((j%w,j//w)); colors[(left[i:i+3].hex(),right[i:i+3].hex())]+=1
    box=None if not changed else [min(x for x,y in changed),min(y for x,y in changed),max(x for x,y in changed)+1,max(y for x,y in changed)+1]
    return {'changed':len(changed),'bbox_xyxy':box,'colors':[[*c,n] for c,n in colors.most_common(5)]}
pairs={}
for a in ('old-initial','neutral-before-intentional-hover','intentional-hover','old-leave','verified-outside','verified-neutral-stable','verified-after-close'):
    pairs[a+'->verified-neutral']=delta(a,'verified-neutral')
pairs['verified-open->verified-neutral']=delta('verified-open','verified-neutral')
result={'scenario':scenario,'sourceCommit':os.environ['SCREENSHOT_REVISION'],'width':w,'height':h,'capture':'actual isolated X11, synthetic, not production','pairs':pairs,
        'files':{name:{'sha256':hashlib.sha256(path.read_bytes()).hexdigest(),'bytes':path.stat().st_size} for name,path in frames.items()}}
(root/'measurement.json').write_text(json.dumps(result,indent=2)+'\n')
print(json.dumps(result,indent=2))
hover=pairs['intentional-hover->verified-neutral']
# A real nonzero controlled hover signature confined to the known pending card.
assert hover['changed']>0 and hover['bbox_xyxy']==[402,713,1122,775], hover
assert any(a=='f5f6f8' and b=='ffffff' and n>0 for a,b,n in hover['colors']),hover
# The independent controlled experiment also preserves the exact real closure
# rule. It does not excuse nonzero differences in the original 21-scene gate.
assert pairs['verified-neutral-stable->verified-neutral']['changed']==0
assert pairs['verified-open->verified-neutral']['changed']>0
assert pairs['verified-after-close->verified-neutral']['changed']==0
PY

if [[ "$scenario" == default ]]; then
  cleanup; pid=''; window=''
  record 'default-fixture-disconnected'
  status=0
  timeout 5s xdotool mousemove --sync 720 744 || status=$?
  printf 'post-disconnect move requested=720,744 status=%s\n' "$status" >> "$log"
  record 'default-post-disconnect-pointer'
fi
