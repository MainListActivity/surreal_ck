#!/usr/bin/env python3
"""Unmodified X11 windows and actual pointer/keyboard evidence (synthetic only)."""
from pathlib import Path
from contextlib import contextmanager
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
import time

binary, out, version, revision = sys.argv[1:5]
out = Path(out)
out.mkdir(parents=True, exist_ok=True)
assert version in ("before", "after")
SIZES = [(916,549),(900,510),(480,360),(1440,900),(184,133)]
EXTREME = (184,133)  # 200x150 Windows outer minus observed 16x39, plus 22px fixture marker.
SCENES = ["private","account","file","group"]
BOUNDARY = [(820,549),(821,549)]
manifest = out / "manifest.jsonl"
results = out / "results.jsonl"

def run(*args):
    return subprocess.check_output([str(a) for a in args], text=True).strip()

def xdo(*args):
    return run("xdotool", *args)

def require(condition, detail):
    if not condition:
        raise AssertionError(detail)

def poll(fn, description):
    for _ in range(100):
        value = fn()
        if value:
            return value
        time.sleep(.2)
    raise AssertionError(description)

def contained(a,b):
    x,y,w,h=a; X,Y,W,H=b
    return w>0 and h>0 and x>=X-.8 and y>=Y-.8 and x+w<=X+W+.8 and y+h<=Y+H+.8

def nonoverlap_vertical(a,b):
    return a[1]+a[3]<=b[1]+.8

def disjoint(a,b):
    return (a[0]+a[2]<=b[0]+.8 or b[0]+b[2]<=a[0]+.8
            or a[1]+a[3]<=b[1]+.8 or b[1]+b[3]<=a[1]+.8)

def rect(log,label,w,h):
    key=f"low-window:bounds:{label}:{w}x{h}:"
    matches=[l.split(key,1)[1] for l in log.read_text(errors="replace").splitlines() if key in l]
    if not matches: return None
    return tuple(map(float,matches[-1].split(",")))

@contextmanager
def native_window(scene,w,h,list_mode=False,suffix="",observed_sizes=None):
    log=out/f"{version}-{w}x{h}-{scene}{'-list' if list_mode else ''}{suffix}.log"
    flags=["--low-window-fixture","--account-visual-fixture"]
    if version=="before": flags.append("--baseline")
    if scene=="group": flags.append("--group")
    if scene=="account": flags.append("--account")
    if list_mode: flags.append("--list")
    with tempfile.TemporaryDirectory(prefix="jiji-low-layout-") as profile:
        runtime=Path(profile)/"runtime";runtime.mkdir(mode=0o700)
        env={k:os.environ[k] for k in ("PATH","DISPLAY","XAUTHORITY") if k in os.environ}
        env.update(HOME=profile,XDG_RUNTIME_DIR=str(runtime),LANG="C.UTF-8",GDK_BACKEND="x11",GDK_SCALE="1",GDK_DPI_SCALE="1",GSETTINGS_BACKEND="memory",GTK_USE_PORTAL="0",NO_AT_BRIDGE="1")
        with log.open("w") as trace:
            proc=subprocess.Popen([binary,*flags],env=env,stdout=trace,stderr=subprocess.STDOUT)
            try:
                def found():
                    if proc.poll() is not None: raise AssertionError("Native fixture exited")
                    p=subprocess.run(["xdotool","search","--onlyvisible","--all","--pid",str(proc.pid),"--name","^吉吉桌面布局"],text=True,capture_output=True)
                    return next(iter(p.stdout.splitlines()),None)
                window=poll(found,"Native window missing")
                require(xdo("getwindowpid",window)==str(proc.pid),"Window must belong to native process")
                xdo("windowsize",window,w,h)
                xdo("windowfocus","--sync",window)
                def size():
                    info=run("xwininfo","-id",window)
                    width=int(re.search(r"^\s*Width:\s*(\d+)",info,re.M)[1])
                    height=int(re.search(r"^\s*Height:\s*(\d+)",info,re.M)[1])
                    return (width,height) if (width,height)==(w,h) else None
                try:
                    actual=poll(size,"Actual X11 geometry failed")
                    if observed_sizes is not None:
                        observed_sizes.append(list(actual))
                except AssertionError:
                    info=run("xwininfo","-id",window)
                    actual_w=int(re.search(r"^\s*Width:\s*(\d+)",info,re.M)[1])
                    actual_h=int(re.search(r"^\s*Height:\s*(\d+)",info,re.M)[1])
                    refused=out/f"{version}-{w}x{h}-{scene}-actual-{actual_w}x{actual_h}.png"
                    run("import","-silent","-window",window,refused)
                    print(f"low-window:geometry-refused:{version}:{scene}:{w}x{h}:actual={actual_w}x{actual_h}",flush=True)
                    raise
                require(xdo("getwindowfocus")==window,"Native window not focused")
                time.sleep(1.5)
                yield window,proc,log
            finally:
                proc.terminate()
                try: proc.wait(timeout=5)
                except subprocess.TimeoutExpired: proc.kill();proc.wait()

def capture(window,proc,scene,w,h,log,suffix="",geometry=None):
    require(proc.poll() is None,"Native fixture not alive before capture")
    xdo("windowfocus","--sync",window)
    require(xdo("getwindowfocus")==window,"Native window lost actual focus")
    # Neutral marker, not pressed/hovered button.
    xdo("mousemove","--window",window,2,2)
    time.sleep(.5)
    path=out/f"{version}-{w}x{h}-{scene}{suffix}.png"
    run("import","-silent","-window",window,path)
    require(run("identify","-format","%w %h",path)==f"{w} {h}","Native PNG geometry differs")
    require(run("identify","-format","%[hex:p{0,0}]",path).upper().startswith("FFE7A2"),"Synthetic marker missing")
    require(float(run("identify","-format","%[fx:standard_deviation]",path))>.02,"Blank native capture")
    row={"version":version,"sourceCommit":revision,"platform":"Linux NSH X11 DPR1 synthetic","scene":scene,"suffix":suffix,"width":w,"height":h,"renderedClientViewport":[w,h],"scale":1,"file":path.name,"sha256":hashlib.sha256(path.read_bytes()).hexdigest(),"bytes":path.stat().st_size,"focused":True,"modeledWindowsClient":[184,111] if (w,h)==EXTREME else None,"log":log.name,"bounds":geometry or {}}
    with manifest.open("a") as f:f.write(json.dumps(row,ensure_ascii=False)+"\n")
    print(f"low-window:capture:{version}:{w}x{h}:{scene}{suffix}:{row['sha256']}",flush=True)

def bounds(log,label,w,h):
    return poll(lambda:rect(log,label,w,h),f"Missing real geometry: {label} {w}x{h}")

def rail_bounds(log,w,h):
    return rect(log,"rail-scroll",w,h) or bounds(log,"rail-content",w,h)

def reachable(window,log,label,w,h,clip):
    # Scroll the actual bounded rail/list. A child outside its viewport cannot
    # count as clickable from its absolute rectangle alone.
    for _ in range(14):
        a=bounds(log,label,w,h); b=clip()
        if contained(a,b):
            return a
        ax,ay,aw,ah=a; bx,by,bw,bh=b
        require(aw>0 and ah>0 and aw<=bw+1 and ah<=bh+1,"Control larger than actual scroll viewport")
        xdo("mousemove","--window",window,round(bx+bw/2),round(by+bh/2))
        xdo("click","--repeat",2,5 if ay+ah>by+bh else 4)
        time.sleep(.35)
    raise AssertionError(f"Control not reachable after physical scroll: {label} {w}x{h}")

def click(window,a):
    x,y,w,h=a
    xdo("mousemove","--window",window,round(x+w/2),round(y+h/2))
    xdo("click",1)

def check_input(window,log,w,h):
    row=bounds(log,"message-row",w,h)
    compiler=bounds(log,"composer",w,h); inp=bounds(log,"composer-input",w,h)
    require(contained(inp,compiler),"Input extends outside its own composer")
    if (w,h)==EXTREME:
        clip=lambda:bounds(log,"thread-scroll",w,h)
        require(contained(clip(),row),"Extreme thread scroll extends outside the message row")
        inp=reachable(window,log,"composer-input",w,h,clip)
    else:
        require(contained(compiler,row),"Composer/input clipped or overlapping")
    click(window,inp)
    xdo("type","--clearmodifiers","--delay","30","layout-check")
    poll(lambda:"low-window:input:readback-ok" in log.read_text(errors="replace"),"Actual keyboard draft readback failed")

def nav_click(window,log,label,w,h):
    marker=f"low-window:nav:{label}"
    pre=log.read_text(errors="replace").count(marker)
    a=reachable(window,log,label,w,h,lambda:rail_bounds(log,w,h))
    click(window,a)
    poll(lambda:log.read_text(errors="replace").count(marker)>pre,f"Actual rail click did not dispatch: {label}")
    print(f"low-window:clicked:{w}x{h}:{label}:{a}",flush=True)

def layout(window,proc,scene,w,h,log):
    full=(0,0,w,h); row=bounds(log,"message-row",w,h); rail=rail_bounds(log,w,h)
    header=bounds(log,"chat-header",w,h); title=bounds(log,"chat-title",w,h)
    composer=bounds(log,"composer",w,h); inp=bounds(log,"composer-input",w,h)
    file=rect(log,"file-viewport",w,h) if scene=="group" else bounds(log,"file-viewport",w,h)
    geometry={"row":row,"rail":rail,"header":header,"title":title,"composer":composer,"input":inp,"fileViewport":file}
    actions={}
    for label in ("查找聊天记录","发起语音通话","发起视频会议","会话详情","group-badge"):
        action=rect(log,label,w,h)
        if action and action[2]>0 and action[3]>0: actions[label]=action
    geometry["titleNeighbors"]=actions
    if (w,h)==EXTREME:
        geometry["threadScroll"]=bounds(log,"thread-scroll",w,h)
        slots=["header-back-slot","header-title-slot"]
        if scene!="group": slots += ["header-search-slot","header-video-slot"]
        slots += ["header-details-slot"]
        geometry["headerSlots"]={slot:bounds(log,slot,w,h) for slot in slots}
    if scene=="account":
        geometry["accountPanel"]=bounds(log,"account-panel",w,h)
    # Capture the actual initial state even if a strict assertion fails.
    capture(window,proc,scene,w,h,log,geometry=geometry)
    print("low-window:actual-geometry:" + json.dumps({
        "scene":scene,"width":w,"height":h,"bounds":geometry
    },ensure_ascii=False),flush=True)
    require(contained(row,full) and contained(rail,row),"Message row/rail escaped native viewport")
    require(rail[0]+rail[2]<=header[0]+.8,"Rail and chat header overlap")
    require(contained(title,header),"Long chat/group title escaped header")
    required_actions={"会话详情","group-badge"} if scene=="group" else {"会话详情","查找聊天记录","发起视频会议"}
    if scene!="group" and w>820: required_actions.add("发起语音通话")
    require(required_actions.issubset(actions),f"Actual header action missing: {required_actions-set(actions)}")
    for label,action in actions.items():
        require(contained(action,header),f"Header action outside its own viewport: {label}")
        require(disjoint(title,action),f"Long title overlaps neighboring action {label}")
    require(contained(inp,composer),"Composer input leaves its own composer")
    require(nonoverlap_vertical(header,composer),"Header and composer overlap")
    if (w,h)==EXTREME:
        require(contained(geometry["threadScroll"],row),"Extreme scroll extends outside actual message row")
        slots=geometry["headerSlots"]
        require(contained(title,slots["header-title-slot"]),"Tiny title escaped its dedicated native row")
        require(all(contained(slot,header) for slot in slots.values()),"Tiny header row escaped the header")
        ordered=list(slots.values())
        require(all(nonoverlap_vertical(a,b) and b[1]-a[1]-a[3]>=1.2 for a,b in zip(ordered,ordered[1:])),"Tiny title/action rows lack actual separation")
        for action,slot in (("查找聊天记录","header-search-slot"),("发起视频会议","header-video-slot"),("会话详情","header-details-slot")):
            if action in actions:
                require(contained(actions[action],slots[slot]),"Real action escaped its dedicated row: "+action)
    else:
        require(contained(header,row) and contained(composer,row),"Header/composer outside message row")
    if scene!="group":
        require(contained(file,full) and nonoverlap_vertical(row,file),"File transfer viewport overlaps message row")
    else:
        require(rect(log,"file-panel",w,h) is None,"Group fixture must not mount a file-transfer panel")
    if scene=="account":
        account=geometry["accountPanel"]
        require(contained(account,full) and rail[0]+rail[2]<=account[0]+.8,"Account overlay obscures left rail or leaves window")
    if scene!="account":
        check_input(window,log,w,h)
    if scene=="file":
        panel=bounds(log,"file-panel",w,h)
        if panel[3]>file[3]+.8:
            xdo("mousemove","--window",window,round(file[0]+file[2]/2),round(file[1]+file[3]/2))
            xdo("click","--repeat",6,5)
            poll(lambda:bounds(log,"file-panel",w,h)[1]<panel[1]-.8,"Actual file transfer panel did not scroll")
        capture(window,proc,scene,w,h,log,"-scrolled",geometry)
    for label in ("设置","文件","通讯录","会议","消息"):
        nav_click(window,log,label,w,h)
    if scene=="account":
        # The actual account close control, never a synthetic profile toggle.
        key=f"account-layout:bounds:关闭账号面板:{w}x{h}:"
        def close_rect():
            rows=[l.split(key,1)[1] for l in log.read_text(errors="replace").splitlines() if key in l]
            return tuple(map(float,rows[-1].split(","))) if rows else None
        close=poll(close_rect,"Missing actual account close control")
        require(contained(close,bounds(log,"account-panel",w,h)),"Account close control clipped")
        click(window,close)
        poll(lambda:"low-window:account:false" in log.read_text(errors="replace"),"Actual account close control did not close overlay")
    listing=bounds(log,"session-list",w,h)
    scroll=lambda:bounds(log,"list-viewport" if (w,h)==EXTREME else "session-scroll",w,h)
    for label in ("direct-list-title","group-list-title"):
        name_rect=reachable(window,log,label,w,h,scroll)
        require(contained(name_rect,listing) and contained(name_rect,bounds(log,"session-scroll",w,h)),"List title escapes actual list/inner scroll viewport")
        timestamp=bounds(log,label.replace("-title","-time"),w,h)
        pin=bounds(log,label.replace("-title","-pin"),w,h)
        require(disjoint(name_rect,pin) and name_rect[0]+name_rect[2]<=pin[0]+.8,"List title overlaps its pin")
        require(disjoint(name_rect,timestamp),"List title overlaps timestamp")
        if (w,h)==EXTREME:
            require(name_rect[1]+name_rect[3]<=timestamp[1]+.8,"Extreme list timestamp must be on its own following line")
        else:
            require(name_rect[0]+name_rect[2]<=timestamp[0]+.8,"List title exceeds allocated inline width")
        capture(window,proc,scene,w,h,log,"-"+label,{"list":listing,"title":name_rect,"timestamp":timestamp,"pin":pin,"listScroll":scroll()})
    if scene=="account":
        title_rect=reachable(window,log,"direct-list-title",w,h,scroll)
        click(window,title_rect)
        check_input(window,log,w,h)

def resize_same_window(window,proc,w,h,observed_sizes):
    require(proc.poll() is None,"Native fixture exited during resize")
    require(xdo("getwindowpid",window)==str(proc.pid),"Resize changed native process")
    xdo("windowsize",window,w,h)
    xdo("windowfocus","--sync",window)
    def actual_size():
        info=run("xwininfo","-id",window)
        return (int(re.search(r"^\s*Width:\s*(\d+)",info,re.M)[1]),
                int(re.search(r"^\s*Height:\s*(\d+)",info,re.M)[1]))
    def verified_size():
        actual=actual_size()
        return actual if actual==(w,h) else None
    actual=poll(verified_size,f"Actual resize refused {w}x{h}")
    observed_sizes.append(list(actual))
    require(xdo("getwindowfocus")==window,"Resized window lost actual focus")
    require(proc.poll() is None and xdo("getwindowpid",window)==str(proc.pid),"Native process did not survive resize")
    time.sleep(.6)
    print(f"low-window:actual-resize:{w}x{h}:same-process=true",flush=True)

def resize_draft_smoke(scene,observed_sizes):
    # Verify on the same real native process and stable synthetic scope:
    # keyboard creates the original draft, never programmatically seed it.
    # After returning from the actual minimum-size client, append one
    # character through the real input. The witness only passes if the
    # ORIGINAL text was retained by the real field and the append succeeded.
    w,h=916,549
    with native_window(scene,w,h,suffix="-resize-smoke",observed_sizes=observed_sizes) as (window,proc,log):
        check_input(window,log,w,h)
        capture(window,proc,scene,w,h,log,"-draft-before-shrink")
        resize_same_window(window,proc,*EXTREME,observed_sizes)
        capture(window,proc,scene,*EXTREME,log,"-draft-shrunk")
        resize_same_window(window,proc,w,h,observed_sizes)
        row=bounds(log,"message-row",w,h)
        composer=bounds(log,"composer",w,h)
        inp=bounds(log,"composer-input",w,h)
        require(contained(composer,row) and contained(inp,composer),"Restored draft input not fully reachable")
        click(window,inp)
        xdo("key","--clearmodifiers","End")
        xdo("type","--clearmodifiers","--delay","30","Z")
        poll(lambda:"low-window:input:resize-readback-ok" in log.read_text(errors="replace"),
             "Resizing lost original draft or keyboard append")
        require(proc.poll() is None and xdo("getwindowpid",window)==str(proc.pid),"Native process lost after draft readback")
        capture(window,proc,scene,w,h,log,"-draft-restored")
        print(f"low-window:resize-draft-survived:{scene}:916x549→184x133→916x549:actual-keyboard-readback",flush=True)

failures=[]
# The user's true minimum-size contract is independent of full-display
# diagnostics: crash-free and draft-preserving. Run even when a complete
# extreme layout above failed; neither condition may disappear in the log.
if version=="after":
    for scene in ("private","group"):
        observed_sizes=[]
        requested_sizes=[[916,549],[184,133],[916,549]]
        try:
            resize_draft_smoke(scene,observed_sizes)
            status="passed"
            reason=None
        except Exception as error:
            status="failed"
            reason=str(error)
            failures.append((184,133,scene+"-resize-draft",reason))
            print(f"low-window:resize-draft-FAILED:{scene}:{reason}",flush=True)
        with results.open("a") as f:
            f.write(json.dumps({"version":version,"scene":scene+"-resize-draft",
                "status":status,"reason":reason,"requestedSizes":requested_sizes,"actualSizes":observed_sizes},ensure_ascii=False)+"\n")

for w,h in SIZES+BOUNDARY:
    for scene in (SCENES if (w,h) in SIZES else ["private"]):
        with native_window(scene,w,h) as (window,proc,log):
            status="captured-before"
            reason=None
            try:
                if version=="before":
                    capture(window,proc,scene,w,h,log)
                else:
                    layout(window,proc,scene,w,h,log)
                    status="passed"
            except Exception as error:
                status="failed"
                reason=str(error)
                failures.append((w,h,scene,reason))
                # Preserve the initial actual window and actual failure state.
                if not (out/f"{version}-{w}x{h}-{scene}.png").is_file():
                    capture(window,proc,scene,w,h,log)
                capture(window,proc,scene,w,h,log,"-failure")
                print(f"low-window:FAILED:{w}x{h}:{scene}:{reason}",flush=True)
            with results.open("a") as f:
                f.write(json.dumps({"version":version,"width":w,"height":h,"scene":scene,"status":status,"reason":reason},ensure_ascii=False)+"\n")
    if version=="before" and (w,h) in SIZES:
        # At the narrow viewport, the old responsive screen is a separate
        # list. Capture the actual old list, not a synthetic redraw.
        with native_window("private",w,h,list_mode=True) as (window,proc,log):
            capture(window,proc,"private",w,h,log,"-list")
if failures:
    raise AssertionError(f"{len(failures)} genuine native layout/draft failure(s); original evidence retained")
