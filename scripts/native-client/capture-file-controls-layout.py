#!/usr/bin/env python3
"""Real isolated Linux/X11 layout and file button intents; no file/network I/O."""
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

binary, output, revision, version = sys.argv[1:5]
out = Path(output)
out.mkdir(parents=True, exist_ok=True)
assert version in ("before", "after")
SIZES = [(1180, 760), (800, 560), (900, 510), (1440, 900)]
BUTTONS = ("选择文件", "确认发送")
NAV = ("设置", "文件", "通讯录", "会议", "消息")

def need(ok, reason):
    if not ok:
        raise AssertionError(reason)

def run(*args):
    return subprocess.check_output([str(x) for x in args], text=True).strip()

def xdo(*args):
    return run("xdotool", *args)

def poll(fn, reason, count=80):
    for _ in range(count):
        value = fn()
        if value:
            return value
        time.sleep(.2)
    raise AssertionError(reason)

def read(log):
    return log.read_text(errors="replace")

def marker(log, name):
    return read(log).count("low-window:" + name)

def current_rect(log, name, w, h):
    prefix = f"low-window:bounds:{name}:{w}x{h}:"
    rows = [s.split(prefix, 1)[1] for s in read(log).splitlines() if prefix in s]
    return tuple(map(float, rows[-1].split(","))) if rows else None

def rect(log, name, w, h):
    return poll(lambda: current_rect(log, name, w, h), f"Missing rendered bounds {name}")

def opened_account_geometry(lines, start, w, h):
    # Hidden controls report a truthy (0,0,0,0) tuple. Only accept newly
    # measured positive geometry from the current open transition.
    fresh=lines[start:]
    events=[(i,line) for i,line in enumerate(fresh)
            if line in ("low-window:account:true","low-window:account:false")]
    if not events or events[-1][1]!="low-window:account:true":
        return None
    current=fresh[events[-1][0]+1:]
    def positive(prefix):
        matches=[line.split(prefix,1)[1] for line in current if prefix in line]
        if not matches:
            return None
        r=tuple(map(float,matches[-1].split(",")))
        return r if r[2]>0 and r[3]>0 else None
    panel=positive(f"low-window:bounds:account-panel:{w}x{h}:")
    close=positive(f"account-layout:bounds:关闭账号面板:{w}x{h}:")
    return (panel,close) if panel and close else None

def fits(a,b):
    x,y,w,h=a
    ox,oy,ow,oh=b
    return w>0 and h>0 and x>=ox-.8 and y>=oy-.8 and x+w<=ox+ow+.8 and y+h<=oy+oh+.8

def click(window, r):
    x,y,w,h=r
    xdo("mousemove","--window",window,round(x+w/2),round(y+h/2))
    xdo("click",1)

def reachable(window, log, label, w, h, clip, min_height):
    for _ in range(16):
        r=rect(log,label,w,h)
        area=clip()
        need(r[3]>=min_height-.8 and r[2]>0, f"{label} actual control compressed: {r}")
        if fits(r,area):
            return r
        x,y,rw,rh=r
        ax,ay,aw,ah=area
        need(rw<=aw+.8 and rh<=ah+.8, f"{label} control larger than scroll viewport: {r} / {area}")
        xdo("mousemove","--window",window,round(ax+aw/2),round(ay+ah/2))
        xdo("click","--repeat",2,5 if y+rh>ay+ah else 4)
        time.sleep(.4)
    raise AssertionError(f"{label} remains clipped after actual scrolling: {rect(log,label,w,h)} / {clip()}")

@contextmanager
def launch(w,h):
    log=out/f"{version}-{w}x{h}.log"
    with tempfile.TemporaryDirectory(prefix="jiji-file-controls-") as tmp:
        home=Path(tmp)
        runtime=home/"runtime"
        runtime.mkdir(mode=0o700)
        env={k:os.environ[k] for k in ("PATH","DISPLAY","XAUTHORITY") if k in os.environ}
        env.update(HOME=tmp,XDG_RUNTIME_DIR=str(runtime),LANG="C.UTF-8",GDK_BACKEND="x11",GDK_SCALE="1",
                   GDK_DPI_SCALE="1",GSETTINGS_BACKEND="memory",GTK_USE_PORTAL="0",NO_AT_BRIDGE="1")
        with log.open("w") as trace:
            proc=subprocess.Popen([binary,"--low-window-fixture","--file-controls-fixture","--account-visual-fixture"],
                                  env=env,stdout=trace,stderr=subprocess.STDOUT)
            try:
                def find():
                    need(proc.poll() is None,"Native fixture exited before capture")
                    result=subprocess.run(["xdotool","search","--onlyvisible","--pid",str(proc.pid),
                                           "--name","^吉吉文件控件"],text=True,capture_output=True)
                    return next(iter(result.stdout.splitlines()),None)
                window=poll(find,"No actual synthetic native window")
                need(xdo("getwindowpid",window)==str(proc.pid),"Wrong window process")
                xdo("windowsize",window,w,h)
                xdo("windowfocus","--sync",window)
                def observed():
                    info=run("xwininfo","-id",window)
                    size=(int(re.search(r"^\s*Width:\s*(\d+)",info,re.M)[1]),
                          int(re.search(r"^\s*Height:\s*(\d+)",info,re.M)[1]))
                    return size if size==(w,h) else None
                poll(observed,"Actual window size not as requested")
                need(xdo("getwindowfocus")==window,"Actual window not focused")
                yield window,proc,log
            finally:
                if proc.poll() is None:
                    proc.terminate()
                    try: proc.wait(timeout=5)
                    except subprocess.TimeoutExpired: proc.kill();proc.wait()

def image(window, proc, w,h, name, geometry):
    need(proc.poll() is None,"Native fixture exited before screenshot")
    xdo("windowfocus","--sync",window)
    need(xdo("getwindowfocus")==window,"Window lost actual focus")
    xdo("mousemove","--window",window,2,2)
    time.sleep(.45)
    path=out/f"{version}-{w}x{h}-{name}.png"
    run("import","-silent","-window",window,path)
    need(run("identify","-format","%w %h",path)==f"{w} {h}","Screenshot not actual requested size")
    need(float(run("identify","-format","%[fx:standard_deviation]",path))>.02,"Blank screenshot")
    info={"version":version,"sourceCommit":revision,"platform":"Linux NSH X11 DPR1 synthetic",
          "window":[w,h],"name":name,"file":path.name,"sha256":hashlib.sha256(path.read_bytes()).hexdigest(),
          "bytes":path.stat().st_size,"geometry":geometry}
    with (out/"manifest.jsonl").open("a") as f: f.write(json.dumps(info,ensure_ascii=False)+"\n")
    print(f"file-controls:original:{version}:{w}x{h}:{name}:{info['sha256']}",flush=True)

failures=[]
for w,h in SIZES:
    with launch(w,h) as (window,proc,log):
        full=(0,0,w,h)
        file=lambda: rect(log,"file-viewport",w,h)
        nav=lambda: current_rect(log,"rail-scroll",w,h) or rect(log,"rail-content",w,h)
        rail=lambda: current_rect(log,"rail-viewport",w,h) or nav()
        bounds={"fileViewport":file(),"boundStatus":rect(log,"file-bound-status",w,h),
                "panel":rect(log,"file-panel",w,h),"row":rect(log,"message-row",w,h),
                "rail":rail(),"avatar":rect(log,"个人资料",w,h),
                "composer":rect(log,"composer",w,h),"input":rect(log,"composer-input",w,h)}
        bounds.update({label:rect(log,label,w,h) for label in BUTTONS})
        image(window,proc,w,h,"initial",bounds)
        print("file-controls:initial:"+json.dumps({"version":version,"window":[w,h],"bounds":bounds},
                                                  ensure_ascii=False),flush=True)
        errors=[]
        results={}
        def record(name, attempt):
            try:
                results[name]=attempt()
            except AssertionError as exc:
                errors.append((name,str(exc)))
                results[name]={"status":"failed","reason":str(exc)}
                print(f"file-controls:FAILED:{version}:{w}x{h}:{name}:{exc}",flush=True)
                image(window,proc,w,h,f"failed-{len(errors)}",{})
        def geometry():
            need(fits(bounds["fileViewport"],full),"File viewport leaves client")
            need(bounds["row"][1]+bounds["row"][3]<=bounds["fileViewport"][1]+.8,
                 "File area overlaps message row")
            need(fits(bounds["input"],bounds["composer"]) and fits(bounds["composer"],bounds["row"]),
                 "Composer/input clipped")
            need(bounds["boundStatus"][3]>=14 and fits(bounds["boundStatus"],bounds["fileViewport"]),
                 "Real bound status missing, compressed or initially clipped")
            return {"status":"passed"}
        record("shared-geometry",geometry)
        def input_check():
            click(window,rect(log,"composer-input",w,h))
            xdo("type","--clearmodifiers","--delay","30","layout-check")
            poll(lambda:marker(log,"input:readback-ok"),"Actual keyboard input lost")
            return {"status":"passed"}
        record("keyboard",input_check)
        for label, expected in zip(BUTTONS,("file:selection-ready","file:offer-intent")):
            def action(label=label,expected=expected):
                r=reachable(window,log,label,w,h,file,44. if version=="after" else 32.)
                before=marker(log,expected)
                image(window,proc,w,h,"choose-visible" if label==BUTTONS[0] else "confirm-visible",
                      {"control":r,"fileViewport":file()})
                click(window,r)
                poll(lambda:marker(log,expected)>before,f"Actual {label} did not dispatch")
                if label==BUTTONS[0]:
                    need(marker(log,"file:choose-intent")==1,"Expected one synthetic picker intent")
                else:
                    need(marker(log,"file:offer-intent")==1,"Expected one local offer intent")
                return {"status":"passed","fullBounds":r,"viewport":file(),"witness":expected}
            record(label,action)
        def avatar_check():
            initial=bounds["avatar"]
            initial_full=fits(initial,bounds["rail"]) and initial[3]>=40.
            r=rect(log,"个人资料",w,h)
            if not fits(r,rail()):
                r=reachable(window,log,"个人资料",w,h,nav,40.)
            need(r[3]>=40 and fits(r,rail()),"Avatar remains clipped")
            before=marker(log,"nav:个人资料")
            image(window,proc,w,h,"avatar-visible",{"avatar":r,"rail":rail()})
            line_start=len(read(log).splitlines())
            click(window,r)
            poll(lambda:marker(log,"nav:个人资料")>before,"Actual avatar click not dispatched")
            panel,close=poll(lambda:opened_account_geometry(read(log).splitlines(),line_start,w,h),
                             "Actual opened account panel/close geometry missing")
            print(f"file-controls:opened-account:{version}:{w}x{h}:panel={panel}:close={close}",flush=True)
            need(fits(close,panel),f"Account close clipped: {close} / {panel}")
            need(fits(panel,full),"Actual account panel leaves client")
            prev=marker(log,"account:false")
            click(window,close)
            poll(lambda:marker(log,"account:false")>prev,"Actual account overlay not closed")
            need(initial_full,"Avatar initially clipped by short rail/file split")
            return {"status":"passed","initial":initial,"fullBounds":r,"initialFull":initial_full,
                    "openedPanel":panel,"closeControl":close}
        record("avatar",avatar_check)
        for label in NAV:
            def navigation(label=label):
                r=reachable(window,log,label,w,h,nav,32.)
                before=marker(log,"nav:"+label)
                click(window,r)
                poll(lambda:marker(log,"nav:"+label)>before,f"Actual rail click missing: {label}")
                return {"status":"passed","fullBounds":r,"viewport":nav()}
            record(label,navigation)
        need(proc.poll() is None,"Native fixture did not survive")
        image(window,proc,w,h,"final",{})
        case={"version":version,"window":[w,h],"initial":bounds,"results":results,"errors":errors,
              "status":"failed" if errors else "passed"}
        with (out/"results.jsonl").open("a") as f: f.write(json.dumps(case,ensure_ascii=False)+"\n")
        failures.extend((w,h,name,reason) for name,reason in errors)
print(f"file-controls:completed:{version}:cases={len(SIZES)}:failures={len(failures)}",flush=True)
# 2 means real complete cases with genuine strict diagnostic failures, not a
# dependency/setup failure. Candidate CI requires exit=0 without exception.
sys.exit(2 if failures else 0)
