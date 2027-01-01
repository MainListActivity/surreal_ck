#!/usr/bin/env python3
"""Real isolated Linux/X11 layout and file button intents; no file/network I/O."""
from pathlib import Path
from contextlib import contextmanager
import hashlib
import json
import math
import os
import re
import subprocess
import statistics
import sys
import tempfile
import time

binary, output, revision, version = sys.argv[1:5]
out = Path(output)
out.mkdir(parents=True, exist_ok=True)
assert version in ("before", "after")
SIZES = [(1180, 760), (800, 560), (900, 510), (1440, 900)]
BUTTONS = ("选择文件", "确认发送")
SELECTED_BUTTONS = (*BUTTONS, "取消选择")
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

def rail_containers(version, w, h):
    # The repaired short desktop puts the avatar outside the inner scroll.
    # Select the actual container for this fixed scene, not whichever
    # asynchronously sampled probe happened to report first.
    need(version in ("before", "after") and (w,h) in SIZES,
         "Unknown file-control layout scene")
    if version=="after" and h<=850:
        return "rail-viewport", "rail-scroll"
    if h<=850:
        return "rail-scroll", "rail-scroll"
    return "rail-content", "rail-content"

def positive_rect(r):
    return r if r is not None and r[2]>0 and r[3]>0 else None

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

def selected_geometry(log,w,h):
    previous=None
    def settled():
        nonlocal previous
        area=positive_rect(current_rect(log,"file-viewport",w,h))
        controls={label:positive_rect(current_rect(log,label,w,h)) for label in SELECTED_BUTTONS}
        if area is None or not all(controls.values()):
            previous=None
            return None
        observed=(area,controls)
        if observed==previous:
            return observed
        previous=observed
        return None
    # Wait for two identical positive measurements, not for the alignment
    # assertions to become true. A stable wrong layout must still fail.
    return poll(settled,"Selected controls have no stable rendered geometry")

def label_ink(path,button):
    # Read the captured DPR1 pixels only. Exclude the actual button's
    # rounded/bordered edges; contrast is relative to the interior median
    # so a pale secondary border or dark theme does not become glyph ink.
    x,y,w,h=button
    left,top=math.ceil(x+12),math.ceil(y+4)
    right,bottom=math.floor(x+w-12),math.floor(y+h-4)
    iw,ih=right-left,bottom-top
    need(iw>0 and ih>0,"No real label interior to examine")
    raw=subprocess.check_output(["convert",str(path),"-crop",f"{iw}x{ih}+{left}+{top}",
                                 "+repage","-alpha","off","-depth","8","rgb:-"])
    need(len(raw)==iw*ih*3,"Unexpected raw label pixel count")
    luminance=[(54*raw[i]+183*raw[i+1]+19*raw[i+2])/256 for i in range(0,len(raw),3)]
    background=statistics.median(luminance)
    ink=[(i%iw+left,i//iw+top) for i,v in enumerate(luminance) if abs(v-background)>=70]
    need(20<=len(ink)<=iw*ih*.35,"No distinct label ink (or sampled the surrounding control)")
    ink_left,ink_right=min(a for a,_ in ink),max(a for a,_ in ink)+1
    ink_top,ink_bottom=min(b for _,b in ink),max(b for _,b in ink)+1
    need(ink_right-ink_left>=20 and 8<=ink_bottom-ink_top<=24,"Unexpected label ink extent")
    delta=(ink_top+ink_bottom)/2-(y+h/2)
    return {"inkBounds":[ink_left,ink_top,ink_right-ink_left,ink_bottom-ink_top],
            "verticalDelta":delta,"backgroundLuminance":background,"inkPixels":len(ink)}

def selected_alignment(path,area,controls):
    anchor=controls[BUTTONS[0]]
    metrics={}
    for label,r in controls.items():
        need(r[3]>=43.2 and fits(r,area),f"Selected {label} is clipped or below 44px: {r} / {area}")
        need(abs(r[1]-anchor[1])<=.8 and abs(r[3]-anchor[3])<=.8,
             f"Selected file controls do not have aligned heights: {label} {r} / {anchor}")
        metric=label_ink(path,r)
        need(abs(metric["verticalDelta"])<=3.,
             f"{label} visible text not vertically centered: {metric}")
        metrics[label]={"button":r,**metric}
    return metrics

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
    def painted():
        # GTK can report final geometry before the first X11 frame arrives.
        # Never filter on control positions or replace an already painted frame.
        need(proc.poll() is None and xdo("getwindowfocus")==window,"Lost native window")
        run("import","-silent","-window",window,path)
        need(run("identify","-format","%w %h",path)==f"{w} {h}","Screenshot not actual requested size")
        return float(run("identify","-format","%[fx:standard_deviation]",path))>.02
    poll(painted,"Blank screenshot",count=25 if name=="initial" else 1)
    info={"version":version,"sourceCommit":revision,"platform":"Linux NSH X11 DPR1 synthetic",
          "window":[w,h],"name":name,"file":path.name,"sha256":hashlib.sha256(path.read_bytes()).hexdigest(),
          "bytes":path.stat().st_size,"geometry":geometry}
    with (out/"manifest.jsonl").open("a") as f: f.write(json.dumps(info,ensure_ascii=False)+"\n")
    print(f"file-controls:original:{version}:{w}x{h}:{name}:{info['sha256']}",flush=True)
    return path

failures=[]
for w,h in SIZES:
    with launch(w,h) as (window,proc,log):
        full=(0,0,w,h)
        file=lambda: rect(log,"file-viewport",w,h)
        rail_label,nav_label=rail_containers(version,w,h)
        # Wait for each named, measurable container. Fit is checked only
        # by the original assertions, never used as a readiness condition.
        def measured_container(label):
            return poll(lambda: positive_rect(current_rect(log,label,w,h)),
                        f"Missing positive bounds for actual {label}")
        nav=lambda: measured_container(nav_label)
        rail=lambda: measured_container(rail_label)
        bounds={"fileViewport":file(),"boundStatus":rect(log,"file-bound-status",w,h),
                "panel":rect(log,"file-panel",w,h),"row":rect(log,"message-row",w,h),
                "rail":rail(),"avatar":rect(log,"个人资料",w,h),
                "composer":rect(log,"composer",w,h),"input":rect(log,"composer-input",w,h)}
        bounds.update({label:rect(log,label,w,h) for label in BUTTONS})
        image(window,proc,w,h,"initial",bounds)
        print("file-controls:initial:"+json.dumps({"version":version,"window":[w,h],"bounds":bounds,
                                                  "railContainer":rail_label,"navigationContainer":nav_label},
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
                if version=="after":
                    r=rect(log,label,w,h)
                    need(fits(r,file()) and r[3]>=44.,f"{label} clipped without scrolling")
                else:
                    r=reachable(window,log,label,w,h,file,32.)
                before=marker(log,expected)
                selected=version=="after" and label==BUTTONS[1]
                if selected:
                    area,controls=selected_geometry(log,w,h)
                    r=controls[label]
                else:
                    area,controls=file(),None
                geometry={"control":r,"fileViewport":area}
                if controls:
                    geometry["selectedControls"]=controls
                path=image(window,proc,w,h,"choose-visible" if label==BUTTONS[0] else "confirm-visible",
                           geometry)
                metrics=None
                if selected:
                    need((file(),{item:rect(log,item,w,h) for item in SELECTED_BUTTONS})==(area,controls),
                         "Selected geometry changed during the captured native frame")
                    metrics=selected_alignment(path,area,controls)
                    print("file-controls:selected-alignment:"+json.dumps({"window":[w,h],"controls":metrics},
                                                                          ensure_ascii=False),flush=True)
                click(window,r)
                poll(lambda:marker(log,expected)>before,f"Actual {label} did not dispatch")
                if label==BUTTONS[0]:
                    need(marker(log,"file:choose-intent")==1,"Expected one synthetic picker intent")
                else:
                    need(marker(log,"file:offer-intent")==1,"Expected one local offer intent")
                result={"status":"passed","fullBounds":r,"viewport":file(),"witness":expected}
                if metrics is not None:
                    result["selectedAlignment"]=metrics
                return result
            record(label,action)
        def avatar_check():
            initial=bounds["avatar"]
            initial_full=fits(initial,bounds["rail"]) and initial[3]>=40.
            if version=="after": need(initial_full,"Avatar clipped on initial display")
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
              "railContainer":rail_label,"navigationContainer":nav_label,
              "status":"failed" if errors else "passed"}
        with (out/"results.jsonl").open("a") as f: f.write(json.dumps(case,ensure_ascii=False)+"\n")
        failures.extend((w,h,name,reason) for name,reason in errors)
print(f"file-controls:completed:{version}:cases={len(SIZES)}:failures={len(failures)}",flush=True)
# 2 means real complete cases with genuine strict diagnostic failures, not a
# dependency/setup failure. Candidate CI requires exit=0 without exception.
sys.exit(2 if failures else 0)
