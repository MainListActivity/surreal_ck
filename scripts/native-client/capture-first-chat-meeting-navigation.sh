#!/usr/bin/env bash
# Click the actual Live chat rail and actual formal meeting rail in the same
# isolated native window. Never run the production App, an actor or a browser.
set -euo pipefail
binary=$1; output=$2; prefix=$3; width=$4; content_height=$5; mode=$6
height=$((content_height + 22))
startup_diagnostic=${7:-}
[[ -z "$startup_diagnostic" || ( "$startup_diagnostic" == --startup-diagnostic && "$width" == 1440 && "$content_height" == 900 && "$mode" == on ) ]]
[[ $(basename "$binary") == collaboration_meeting_formal_preview ]]
[[ $(basename "$(dirname "$binary")") == examples ]]
app_home=$(mktemp -d "$RUNNER_TEMP/first-chat-meeting-home.XXXXXX")
mkdir -m 700 "$app_home/runtime" "$app_home/tmp"
: > "$app_home/actions.log"
env -i HOME="$app_home" TMPDIR="$app_home/tmp" PATH="$PATH" DISPLAY="$DISPLAY" XAUTHORITY="$XAUTHORITY" XDG_RUNTIME_DIR="$app_home/runtime" LANG=C.UTF-8 GDK_BACKEND=x11 GDK_SCALE=1 GDK_DPI_SCALE=1 GSETTINGS_BACKEND=memory GTK_USE_PORTAL=0 NO_AT_BRIDGE=1 "$binary" --size "${width}x${content_height}" --first-chat --first-chat-meeting > "$app_home/app.log" 2>&1 &
pid=$!
cleanup() { kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; }
trap cleanup EXIT
fail() {
  echo "$1 ($prefix)" >&2
  cat "$app_home/app.log" "$app_home/actions.log" > "$output/$prefix-witness-failure.log"
  cat "$app_home/app.log" >&2
  exit 1
}
window=''
for _ in $(seq 1 100); do
  kill -0 "$pid" 2>/dev/null || fail 'Navigation fixture exited'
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
neutral() { xdotool mousemove --window "$window" 2 2; sleep .8; }
expect_latest() {
  local category=$1 key=$2 wanted=$3
  for _ in $(seq 1 50); do
    [[ "$(grep -F "$category:$key=" "$app_home/app.log" | tail -n1 || true)" == "$category:$key=$wanted" ]] && return
    kill -0 "$pid" 2>/dev/null || fail 'Navigation fixture exited'
    sleep .1
  done
  fail "Missing actual witness $category:$key=$wanted"
}
record() {
  local name=$1 state=$2
  local file="$output/$prefix-$name.png"
  neutral
  # Preserve the original .8s neutral/capture sequence. Record the actual
  # time, rather than assuming that window readiness is image readiness.
  read -r captured_start _ </proc/uptime
  captured_utc_start=$EPOCHREALTIME
  import -silent -window "$window" "$file"
  captured_utc_end=$EPOCHREALTIME
  read -r captured_end _ </proc/uptime
  test "$(identify -format '%w %h' "$file")" = "$width $height" || fail 'Wrong PNG size'
  read -r a b c d <<< "$(identify -format "%[hex:p{0,0}] %[hex:p{0,21}] %[hex:p{$((width-1)),21}] %[hex:p{$((width-5)),22}]" "$file")"
  for p in "$a" "$b" "$c"; do [[ "$p" == FFE7A2* ]] || fail 'Missing 22px marker'; done
  [[ "$d" != FFE7A2* ]] || fail 'Wrong marker extent'
  python3 - "$file" "$output/manifest.jsonl" "$prefix-$name" "$width" "$content_height" "$state" "$mode" <<'PY'
import hashlib,json,os,sys
path,manifest,name,w,h,state,mode=sys.argv[1:]
w,h=int(w),int(h)
row={'scene':name,'file':os.path.basename(path),'sourceCommit':os.environ['SCREENSHOT_REVISION'],'toolchain':os.environ['SCREENSHOT_TOOLCHAIN'],'width':w,'height':h+22,'contentRect':{'x':0,'y':22,'width':w,'height':h},'deviceScaleFactor':1,'synthetic':True,'production':False,'feature':mode,'state':state,'sha256':hashlib.sha256(open(path,'rb').read()).hexdigest()}
with open(manifest,'a') as f: f.write(json.dumps(row,ensure_ascii=False)+'\n')
PY
}
# The gold selected rail rectangle anchors the next/previous real navigation
# control; confirm the visible unselected glyph/text and background at the
# target, not merely an expected design coordinate. Inspect the actual banner
# with the real #1432 surface color and preserve all raw screenshots.
measure() {
  local png=$1 action=$2
  convert "$png" -depth 8 rgb:"$app_home/pixels.rgb" || return 1
  python3 - "$app_home/pixels.rgb" "$width" "$height" "$action" <<'PY'
import hashlib,json,sys
from collections import deque
path,w,h,action=sys.argv[1:]; w,h=int(w),int(h)
raw=open(path,'rb').read(); assert len(raw)==w*h*3
def rgb(x,y): return raw[(y*w+x)*3:(y*w+x)*3+3]
def boxes(color):
    color=bytes.fromhex(color); p={i//3 for i in range(0,len(raw),3) if raw[i:i+3]==color}; result=[]
    while p:
        a=p.pop(); todo=deque([a]); x0=x1=a%w; y0=y1=a//w
        while todo:
            a=todo.popleft(); x=a%w; y=a//w
            x0=min(x0,x); x1=max(x1,x); y0=min(y0,y); y1=max(y1,y)
            for n in ([a-1] if x else [])+([a+1] if x<w-1 else [])+([a-w] if y else [])+([a+w] if y<h-1 else []):
                if n in p: p.remove(n); todo.append(n)
        result.append((x0,y0,x1-x0+1,y1-y0+1))
    return result
tint=bytes.fromhex('fff6d3'); banner=0
while banner+22<h and rgb(0,22+banner)==tint and rgb(w-1,22+banner)==tint:
    banner+=1
if action=='banner':
    assert 40<=banner<=100, ('first-chat banner missing or clipped',banner)
    if w==360: assert banner==63, ('original narrow first-chat height',banner)
    print(banner,hashlib.sha256(raw[22*w*3:(22+banner)*w*3]).hexdigest())
    raise SystemExit
if action=='thread-back':
    assert w==360 and banner==63, ('mobile first-chat thread',banner)
    x,y=31,22+banner+31
    assert sum(max(rgb(xx,yy))<180 for yy in range(y-17,y+17) for xx in range(x-17,x+17))>=15, 'actual mobile back glyph missing'
    print(x,y)
    raise SystemExit
gold=boxes('ffda46')
# Only the compact message rail uses 48px controls and 6px gaps.
short=action=='meeting' and w==1024 and h-22<=850
rail_height=48 if short else 61
rail=[b for b in gold if b[2:]==(58,rail_height) and (b[1]>=h-80 if w==360 else b[0]<40)]
assert len(rail)==1, ('selected visible real rail',rail)
x,y,bw,bh=rail[0]
if action=='meeting':
    assert 40<=banner<=100 and (w!=360 or banner==63), ('first-chat banner',banner)
    tx=x+(73 if w==360 else 0); ty=y+(0 if w==360 else (54 if short else 74))
    assert (w==360 or ty>=22+banner), ('banner overlaps meeting rail',banner,tx,ty)
elif action in ('return-on','return-off'):
    assert banner==0, ('message notice obscures meeting page',banner)
    code=[b for b in boxes('f4f5f7') if b[2]>=120 and b[3]==44]
    if action=='return-on':
        assert len(code)==1 and any(b[2:]==(88,44) for b in gold), ('native meeting entry controls',code,gold)
    else:
        assert not code and any(b[2:]==(122,44) for b in gold), ('web-only meeting entry controls',code,gold)
    tx=x-(73 if w==360 else 0); ty=y-(0 if w==360 else 74)
else:
    raise AssertionError(action)
assert 0<=tx<tx+58<=w and 22<=ty<ty+bh<=h, ('target outside window',tx,ty)
pixels=[rgb(xx,yy) for yy in range(ty,ty+bh) for xx in range(tx,tx+58)]
# Diagnostic numbers use the exact existing bands and threshold below. On
# desktop Messages, also report three adjacent rail image bands separately;
# these are observations, never substitutes for the target's assertion.
metrics={'action':action,'banner':banner,'target':[tx,ty,58,bh],
         'background':pixels.count(bytes.fromhex('f5f6f8')),
         'iconInk':sum(max(p)<180 for p in pixels[:(bh//2+7)*58]),
         'labelInk':sum(max(p)<180 for p in pixels[(bh//2+7)*58:])}
if action=='meeting' and w!=360:
    metrics['railImageBands']=[]
    for i in range(4):
        yy=y+i*(54 if short else 74)
        if 22<=yy and yy+bh<=h:
            metrics['railImageBands'].append({'index':i,'rect':[x,yy,58,bh//2+7],
                 'darkInk':sum(max(rgb(xx,yy2))<180 for yy2 in range(yy,yy+bh//2+7) for xx in range(x,x+58))})
print('navigation-image-metrics '+json.dumps(metrics),file=sys.stderr,flush=True)
assert pixels.count(bytes.fromhex('f5f6f8'))>2000, ('real navigation background not visible',tx,ty)
# The unchanged native glyph is antialiased against SURFACE: measure actual
# dark ink separately in its icon and label bands rather than exact RGB.
assert sum(max(p)<180 for p in pixels[:(bh//2+7)*58])>=50, ('real navigation icon not visible',tx,ty)
assert sum(max(p)<180 for p in pixels[(bh//2+7)*58:])>=30, ('real navigation label not visible',tx,ty)
print(tx+29,ty+bh//2)
PY
}
# This is evidence collection, not a second chance to pass. A first failed
# frame stays failed. Capture fixed times in the SAME process/window without
# moving the mouse, resizing, refocusing, clicking, or restarting. Analyze
# only after the last capture so pixel analysis does not shift the schedule.
diagnose_frames() {
  local initial=$1 initial_result=$2
  local dir="$output/navigation-diagnostic/$prefix" status=0 frame a b c d marker
  mkdir -p "$dir" || return 1
  python3 - "$dir" "$initial" "$initial_result" "$pid" "$window" "$width" "$height" \
    "$captured_start" "$captured_end" "$captured_utc_start" "$captured_utc_end" <<'PY' || status=1
import datetime, hashlib, json, os, pathlib, re, subprocess, sys, time
root,initial,initial_result,pid,window,width,height,start,end,utc_start,utc_end=sys.argv[1:]
root=pathlib.Path(root); initial=pathlib.Path(initial)
pid,width,height=map(int,(pid,width,height)); window=int(window)
def utc(): return datetime.datetime.now(datetime.timezone.utc).isoformat()
def boot(): return time.clock_gettime(time.CLOCK_BOOTTIME)
def query(args):
    try:
        result=subprocess.run(args,capture_output=True,text=True,timeout=2)
        return result.stdout.strip() if result.returncode==0 else None
    except (OSError,subprocess.TimeoutExpired): return None
def state():
    actual_pid=query(['xdotool','getwindowpid',str(window)])
    focus=query(['xdotool','getwindowfocus'])
    geometry=query(['xwininfo','-id',str(window)]) or ''
    w=re.search(r'^\s*Width: (\d+)$',geometry,re.M)
    h=re.search(r'^\s*Height: (\d+)$',geometry,re.M)
    try:
        os.kill(pid,0); alive=True
    except OSError: alive=False
    return {'pid':int(actual_pid) if actual_pid and actual_pid.isdigit() else None,
            'processAlive':alive,
            'focus':int(focus) if focus and focus.isdigit() else None,
            'size':[int(w[1]),int(h[1])] if w and h else None,
            'viewable':'Map State: IsViewable' in geometry}
expected={'pid':pid,'processAlive':True,'focus':window,'size':[width,height],'viewable':True}
original={'kind':'original','file':os.path.relpath(initial,root),
       'sha256':hashlib.sha256(initial.read_bytes()).hexdigest(),
       'originalResult':initial_result,'startBootSeconds':float(start),
       'endBootSeconds':float(end),'utcStartEpochSeconds':utc_start,'utcEndEpochSeconds':utc_end}
manifest=root/'frames.jsonl'
def append(row):
    with manifest.open('a') as f: f.write(json.dumps(row,sort_keys=True)+'\n')
    print('navigation-diagnostic '+json.dumps(row,sort_keys=True),flush=True)
append(original); origin=boot(); bad=False
for index,offset in enumerate((0.,.4,1.2,2.5)):
    time.sleep(max(0.,origin+offset-boot()))
    before=state(); image=root/f'frame-{index}.png'; began=boot(); began_utc=utc()
    try:
        result=subprocess.run(['import','-silent','-window',str(window),str(image)],timeout=5)
        rc=result.returncode
    except (OSError,subprocess.TimeoutExpired): rc=-1
    ended=boot(); ended_utc=utc(); actual=state()
    captured=rc==0 and image.is_file()
    # A changed focus/window is evidence, not permission to refocus.
    valid=captured and before==expected and actual==expected
    append({'kind':'follow-up','file':image.name,'requestedOffsetSeconds':offset,
            'actualStartOffsetSeconds':began-origin,'elapsedFromOriginalCaptureSeconds':began-float(start),
            'actualEndOffsetSeconds':ended-origin,'utcStart':began_utc,'utcEnd':ended_utc,
            'captureStatus':rc,'sha256':hashlib.sha256(image.read_bytes()).hexdigest() if captured else None,
            'expectedWindow':expected,'observedBefore':before,'observedAfter':actual,'windowVerified':valid})
    bad |= not valid
raise SystemExit(1 if bad else 0)
PY
  # Run the unchanged original banner and target assertions on every fixed
  # frame, including later negative frames. No follow-up frame drives a click.
  for frame in "$initial" "$dir"/frame-{0,1,2,3}.png; do
    if [[ ! -f "$frame" ]] || [[ "$(identify -format '%w %h' "$frame" 2>/dev/null)" != "$width $height" ]]; then
      printf '%s capture missing or wrong size\n' "$(basename "$frame")" | tee -a "$dir/measurements.log"
      status=1
      continue
    fi
    printf '%s\n' "$(basename "$frame")" >> "$dir/measurements.log"
    if marker=$(identify -format "%[hex:p{0,0}] %[hex:p{0,21}] %[hex:p{$((width-1)),21}] %[hex:p{$((width-5)),22}]" "$frame"); then
      read -r a b c d <<< "$marker"
      if [[ "$a" != FFE7A2* || "$b" != FFE7A2* || "$c" != FFE7A2* || "$d" == FFE7A2* ]]; then
        printf 'Wrong original marker extent\n' >> "$dir/measurements.log"
        status=1
      fi
    else
      status=1
    fi
    if ! measure "$frame" banner >> "$dir/measurements.log" 2>&1; then status=1; fi
    if ! measure "$frame" meeting >> "$dir/measurements.log" 2>&1; then status=1; fi
  done
  cat "$dir/measurements.log" || status=1
  return "$status"
}
check_zero() {
  expect_latest meeting-navigation chat-commands 0
  if [[ "$mode" == on ]]; then
    expect_latest meeting-fixture commands 0
    expect_latest meeting-fixture active false
    expect_latest meeting-fixture prejoin None
  else
    expect_latest meeting-fixture web-open-count 0
  fi
  if grep -Eq 'meeting-fixture:command=|meeting-fixture:web-route[:=]|meeting-navigation:chat-commands=[1-9]' "$app_home/app.log"; then
    fail 'Navigation unexpectedly dispatched a chat, meeting, device or browser action'
  fi
}
click() {
  local xy=$1 purpose=$2
  read -r x y <<< "$xy"
  printf 'meeting-navigation:click=%s:%s,%s\n' "$purpose" "$x" "$y" >> "$app_home/actions.log"
  xdotool mousemove --window "$window" "$x" "$y" click 1
  sleep .5
}
expect_latest meeting-navigation page Messages
check_zero
if [[ "$width" == 360 ]]; then
  # The existing mobile thread deliberately has no rail. Use the actual
  # header's back control, so the same still-visible notice precedes the list.
  record messages-thread-first-chat live-first-chat-before-return-to-list
  back=$(measure "$output/$prefix-messages-thread-first-chat.png" thread-back) || fail 'Missing mobile first-chat notice or real back control'
  click "$back" actual-thread-back
fi
record messages-first-chat live-first-chat-and-real-meeting-rail
before="$output/$prefix-messages-first-chat.png"
first=$(measure "$before" banner) || {
  diagnose_frames "$before" failed-banner || true
  fail 'First-chat notice missing before navigation'
}
target=$(measure "$before" meeting) || {
  diagnose_frames "$before" failed-meeting || true
  fail 'Real meeting rail missing or obscured'
}
if [[ "$startup_diagnostic" == --startup-diagnostic ]]; then
  # A cold-start comparison uses the same initial checks; never substitutes
  # for the six original real navigation runs and never performs a click.
  diagnose_frames "$before" passed || fail 'Cold-start diagnostic frame failed'
  expect_latest meeting-navigation page Messages
  check_zero
  cat "$app_home/app.log" "$app_home/actions.log" > "$output/$prefix-witness.log"
  exit 0
fi
click "$target" actual-message-meeting-rail
expect_latest meeting-navigation chat-route Meeting
expect_latest meeting-navigation page Meeting
check_zero
record W02-from-first-chat actual-meeting-entry-after-real-message-navigation
target=$(measure "$output/$prefix-W02-from-first-chat.png" "return-$mode") || fail 'Wrong W02 or hidden message return rail'
click "$target" actual-meeting-message-rail
expect_latest meeting-navigation page Messages
check_zero
record messages-return live-first-chat-still-visible-after-actual-return
after=$(measure "$output/$prefix-messages-return.png" banner) || fail 'First-chat notice lost on return'
test "$first" = "$after" || fail 'First-chat notice changed without explicit dismissal'
measure "$output/$prefix-messages-return.png" meeting >/dev/null || fail 'Meeting rail missing after return'
[[ $(grep -cFx 'meeting-navigation:chat-route=Meeting' "$app_home/app.log") == 1 ]] || fail 'Wrong number of actual meeting navigation events'
printf 'meeting-navigation:banner-before-after=%s\n' "$first" >> "$app_home/actions.log"
compare -metric AE "$before" "$output/$prefix-messages-return.png" null: 2> "$app_home/ae" || true
printf 'meeting-navigation:whole-image-before-after-ae=%s\n' "$(cat "$app_home/ae")" >> "$app_home/actions.log"
cat "$app_home/app.log" "$app_home/actions.log" > "$output/$prefix-witness.log"
