#!/usr/bin/env python3
"""Actual native X11 clicks, full original screenshots and geometry in a synthetic profile.
This fixture actor never authenticates, starts WebRTC, or contacts production."""
import hashlib
import json
import math
import os
from pathlib import Path
import re
import struct
import subprocess
import sys
import tempfile
import time

binary, output, revision, language, mode, sw, sh = sys.argv[1:]
width, height = int(sw), int(sh)
assert language in ("zh", "en") and mode in ("supported", "old", "failed", "closed")
assert (width,height) in ((1180,760),(800,560),(1440,900),(390,844))
root = Path(output)
root.mkdir(parents=True,exist_ok=True)
tag=f"{language}-{width}x{height}-{mode}"
log=root/f"{tag}.log"
wm_log=root/f"{tag}-wm.log"

def need(ok,reason):
    if not ok: raise AssertionError(reason)

def run(*args):
    return subprocess.check_output([str(x) for x in args],text=True,stderr=subprocess.STDOUT).strip()

def xdo(*args): return run("xdotool",*args)
def lines():
    # The fixture app appends measurement and marker records asynchronously.
    # Read one snapshot; only LF-terminated records advance the line watermark.
    # A trailing fragment becomes observable on the next complete snapshot.
    return [row.decode(errors="replace") for row in log.read_bytes().split(b"\n")[:-1]]

def measurement(payload):
    values = tuple(map(float, payload.split(",")))
    need(len(values) == 4 and all(map(math.isfinite, values)),
         "Invalid complete geometry record")
    return values
def poll(fun,reason,tries=100):
    for _ in range(tries):
        value=fun()
        if value: return value
        time.sleep(.15)
    raise AssertionError(reason)

def marker(name):
    poll(lambda:lines().count(name)==1,f"Missing unique actual fixture intent: {name}")
    return lines().index(name)+1

with tempfile.TemporaryDirectory(prefix="group-preview-") as profile:
    runtime=Path(profile)/"runtime"
    runtime.mkdir(mode=0o700)
    env={"HOME":profile,"PATH":os.environ["PATH"],"DISPLAY":os.environ["DISPLAY"],
         "XAUTHORITY":os.environ["XAUTHORITY"],"XDG_RUNTIME_DIR":str(runtime),"LANG":"C.UTF-8",
         "GDK_BACKEND":"x11","GDK_SCALE":"1","GDK_DPI_SCALE":"1","GSETTINGS_BACKEND":"memory",
         "GTK_USE_PORTAL":"0","NO_AT_BRIDGE":"1"}
    with wm_log.open("wb") as wf,log.open("wb") as lf:
        wm=subprocess.Popen(["openbox","--sm-disable"],env=env,stdout=wf,stderr=wf)
        app=None
        try:
            def active_wm():
                try:
                    value=run("xprop","-root","_NET_SUPPORTING_WM_CHECK")
                    match=re.search(r"0x[0-9a-fA-F]+",value)
                    return match and "Openbox" in run("xprop","-id",match.group(),"_NET_WM_NAME")
                except subprocess.CalledProcessError: return False
            poll(active_wm,"No actual isolated Openbox EWMH window")
            args=[binary,"--group-control-fixture","--low-window-fixture"]
            if language=="en": args.append("--en")
            if mode!="supported": args.append("--"+mode)
            app=subprocess.Popen(args,env=env,stdout=lf,stderr=lf)
            def find_window():
                need(app.poll() is None,"Native fixture exited before its window")
                try:
                    return xdo("search","--onlyvisible","--all","--pid",app.pid,
                               "--name","^吉吉在线群聊").splitlines()[0]
                except (subprocess.CalledProcessError,IndexError): return None
            window=poll(find_window,"No actual fixture window")
            need(int(xdo("getwindowpid",window))==app.pid,"Wrong native window")
            xdo("windowsize",window,width,height)
            def geom():
                value=run("xwininfo","-id",window)
                return tuple(int(re.search(rf"{k}:\s*(\d+)",value).group(1)) for k in ("Width","Height"))
            poll(lambda:geom()==(width,height),"Requested actual client geometry not reached")
            xdo("windowraise",window)
            run("timeout","8s","xdotool","windowactivate","--sync",window)
            def require_active():
                def active():
                    status=[r for r in lines() if r.startswith("group-fixture:lifecycle=")]
                    return status and status[-1]=="group-fixture:lifecycle=active" and xdo("getwindowfocus")==window and xdo("getactivewindow")==window
                poll(active,"Actual GTK/X11 foreground not confirmed")
                need(geom()==(width,height),"Unexpected resize")
            def samples(name,start=0):
                prefix=f"low-window:bounds:{name}:{width}x{height}:"
                return [measurement(r[len(prefix):])
                        for r in lines()[start:] if r.startswith(prefix)]
            def rect(name,start=0):
                rows=samples(name,start)
                r=rows[-1] if rows else None
                return r if r and r[2]>0 and r[3]>0 else None
            def fits(r,clip):
                x,y,w,h=r;cx,cy,cw,ch=clip
                return x>=cx-.8 and y>=cy-.8 and x+w<=cx+cw+.8 and y+h<=cy+ch+.8
            def settled(name,start=0):
                # The isolated renderer now logs real measurements every 150ms,
                # including unchanged ones. Three *fresh* observations must
                # agree before judging geometry; never poll for containment.
                first=max(start,len(lines()))
                def current():
                    rows=samples(name,first)
                    if len(rows)>=3 and rows[-3:]==[rows[-1]]*3 and rows[-1][2]>0 and rows[-1][3]>0:
                        return rows[-1]
                    return None
                return poll(current,f"Missing or unstable current real geometry {name}")
            def get(name,start=0,clip=None):
                r=settled(name,start)
                if clip is not None: need(fits(r,clip),f"Clipped {name}: {r} vs {clip}")
                return r
            def scroll_to(name,start=0):
                clip=get("group-scroll",start)
                need(fits(clip,(0,0,width,height)),"Group scroll viewport overflows window")
                x,y,w,h=clip
                for _ in range(36):
                    r=settled(name,start)
                    if fits(r,clip):
                        need(r[3]>=43.2,f"Hit area too small: {name} {r}")
                        return r
                    # A real wheel scroll may reveal a measured offscreen control.
                    # Its next settled rectangle is judged, never a stale or
                    # extrapolated hit target; no click is retried.
                    direction=4 if r[1]<y else 5
                    start=len(lines())
                    xdo("mousemove","--window",window,round(x+w/2),round(y+h/2))
                    xdo("click","--repeat","2",direction)
                raise AssertionError(f"Cannot reveal {name}: {rect(name,start)} / {clip}")
            def preferences_geometry(start):
                scroll_to("group-pin",start)
                scroll_to("group-mute",start)
                clip=get("group-scroll",start)
                # Both full controls must occupy the same actual settled frame.
                return {"pin":get("group-pin",start,clip),"mute":get("group-mute",start,clip)}
            def click_rect(r,name):
                require_active()
                need(fits(r,(0,0,width,height)),"Click target outside actual viewport")
                need(rect(name)==r,f"Current target moved before click: {name}: {rect(name)} vs {r}")
                x,y,w,h=r
                cx,cy=round(x+w/2),round(y+h/2)
                print(f"physical-click {tag} {name} rect={r} center={(cx,cy)}",flush=True)
                xdo("mousemove","--window",window,cx,cy)
                xdo("click",1)
            def raw_rgb(path):
                data=subprocess.check_output(["convert",str(path),"-alpha","off","-colorspace","sRGB","-depth","8","rgb:-"])
                need(len(data)==width*height*3,"Screenshot pixel geometry mismatch")
                return data
            def pixel(rgb,x,y):
                at=(round(y)*width+round(x))*3
                return tuple(rgb[at:at+3])
            def near(color,expected):
                return len(color)==len(expected)==3 and all(abs(a-b)<=4 for a,b in zip(color,expected))
            def ink(rgb,r):
                x,y,w,h=r
                count=0
                for yy in range(max(0,round(y)),min(height,round(y+h))):
                    for xx in range(max(0,round(x)),min(width,round(x+w))):
                        if max(pixel(rgb,xx,yy))<175:
                            count+=1
                            if count>=8: return True
                return False
            def painted(rgb,geometry,ink_fields,gold_fields):
                # The actual synthetic banner rules out a pre-paint white
                # window. A measured text rectangle must contain visible ink,
                # and the actual button extent must be painted in its own fill.
                if not all(near(pixel(rgb,x,10),(255,231,162)) for x in (5,width-5)):
                    return False
                for name in ink_fields:
                    if not ink(rgb,geometry[name]): return False
                for name in gold_fields:
                    x,y,w,h=geometry[name]
                    if not near(pixel(rgb,x+w-8,y+h/2),(255,218,70)): return False
                return True
            def capture(scene,geometry=None,ink_fields=(),gold_fields=()):
                require_active()
                geometry=geometry or {}
                for name in (*ink_fields,*gold_fields):
                    need(fits(geometry[name],(0,0,width,height)),f"Paint witness clipped: {name}")
                scratch=Path(profile)/"current-original.png"
                previous=None
                def frame():
                    nonlocal previous
                    require_active()
                    subprocess.run(["import","-window",window,str(scratch)],check=True)
                    raw=scratch.read_bytes()
                    need(raw[:8]==b"\x89PNG\r\n\x1a\n" and struct.unpack(">II",raw[16:24])==(width,height),"Original PNG geometry mismatch")
                    rgb=raw_rgb(scratch)
                    fingerprint=hashlib.sha256(rgb).hexdigest()
                    valid=painted(rgb,geometry,ink_fields,gold_fields)
                    stable=valid and previous==fingerprint
                    previous=fingerprint if valid else None
                    return (raw,fingerprint) if stable else None
                raw,pixels=poll(frame,f"Actual {scene} frame not painted and stable",tries=60)
                path=root/f"{tag}-{scene}.png"
                path.write_bytes(raw)
                row={"scene":f"{tag}-{scene}","revision":revision,"language":language,"mode":mode,
                     "viewport":[width,height],"synthetic":True,"production":False,"windowActive":True,
                     "dpr":1,"bytes":len(raw),"sha256":hashlib.sha256(raw).hexdigest(),"geometry":geometry,
                     "paintedPixelsSha256":pixels,"paintedInk":list(ink_fields),"paintedGold":list(gold_fields)}
                with (root/"manifest.jsonl").open("a") as m: m.write(json.dumps(row,ensure_ascii=False)+"\n")
            require_active()
            setup_scroll=get("group-scroll",clip=(0,0,width,height))
            setup_toggle=get("group-toggle",clip=(0,0,width,height))
            capture("setup",{"scroll":setup_scroll,"toggle":setup_toggle},("toggle",),("toggle",))
            if mode!="supported":
                need(rect("group-create") is None,"Create control appeared for unavailable contract")
                click_rect(scroll_to("group-refresh"),"group-refresh")
                fresh=marker("group-fixture:refresh:capability-preserved")
                toggle=get("group-toggle",fresh,clip=(0,0,width,height))
                need(rect("group-create",fresh) is None,"Refresh incorrectly exposes creation")
                capture("refreshed",{"toggle":toggle},("toggle",),("toggle",))
                absence_start=len(lines())
                get("group-toggle",absence_start,clip=(0,0,width,height))
                need(rect("group-create",absence_start) is None,"Painted unavailable state exposed creation")
            else:
                for name in ["group-name","group-member-b","group-member-c","group-member-e"]:
                    r=scroll_to(name)
                    click_rect(r,name)
                    if name=="group-name": xdo("type","--clearmodifiers","Fixture group")
                r=scroll_to("group-create")
                capture("create-visible",{"create":r},("create",),("create",))
                click_rect(r,"group-create")
                fresh=marker("group-fixture:create:exact-name-two-online-members-once")
                input_rect=get("composer-input",fresh,clip=(0,0,width,height))
                toggle=get("group-toggle",fresh,clip=(0,0,width,height))
                need(input_rect[3]>=43.2,"Actual group composer too small")
                need(toggle[2]>setup_toggle[2]+1,"Actual thread toggle not mounted")
                capture("created-thread",{"input":input_rect,"toggle":toggle},("toggle",),("toggle",))
                click_rect(input_rect,"composer-input")
                xdo("type","--clearmodifiers","Fixture message")
                xdo("key","--clearmodifiers","Return")
                fresh=marker("group-fixture:send:exact-draft-once")
                composer=get("composer-input",fresh,clip=(0,0,width,height))
                body=get("group-fixture-message-body",fresh,clip=(0,0,width,height))
                receipt=get("group-fixture-confirmed-receipt",fresh,clip=(0,0,width,height))
                need(body[1]+body[3]<=receipt[1]+.8 and receipt[1]+receipt[3]<=composer[1]+.8,
                     "Actual confirmed body/label is not in visible history above composer")
                capture("actual-intent-receipt",{"body":body,"receipt":receipt,"composer":composer},("body","receipt"))
                start=len(lines())
                click_rect(get("group-toggle",clip=(0,0,width,height)),"group-toggle")
                pin=scroll_to("group-pin",start)
                click_rect(pin,"group-pin")
                start=marker("group-fixture:pin:true:exact-created-group")
                mute=scroll_to("group-mute",start)
                click_rect(mute,"group-mute")
                marker("group-fixture:mute:true:exact-created-group")
                start=marker("group-fixture:preference-readback:true:true:steps=2")
                capture("preferences-on",preferences_geometry(start),("pin","mute"),("pin","mute"))
                click_rect(scroll_to("group-pin",start),"group-pin")
                start=marker("group-fixture:pin:false:exact-created-group")
                click_rect(scroll_to("group-mute",start),"group-mute")
                marker("group-fixture:mute:false:exact-created-group")
                start=marker("group-fixture:preference-readback:false:false:steps=4")
                capture("preferences-off",preferences_geometry(start),("pin","mute"),("pin","mute"))
                r=scroll_to("group-join",start)
                capture("invitation-visible",{"join":r},("join",),("join",))
                click_rect(r,"group-join")
                join_start=marker("group-fixture:join:exact-invitation-once")
                joined_input=get("composer-input",join_start,clip=(0,0,width,height))
                toggle=get("group-toggle",join_start,clip=(0,0,width,height))
                need(toggle[2]>setup_toggle[2]+1,"Actual joined thread toggle not mounted")
                capture("joined-thread",{"input":joined_input,"toggle":toggle},("toggle",),("toggle",))
                start=len(lines())
                click_rect(get("group-toggle",clip=(0,0,width,height)),"group-toggle")
                r=scroll_to("group-revoke",start)
                capture("member-waiting-and-failure",{"withdraw":r},("withdraw",),("withdraw",))
                click_rect(r,"group-revoke")
                start=marker("group-fixture:revoke:exact-pending-member")
                r=scroll_to("group-retry",start)
                capture("failed-member-action",{"retry":r},("retry",),("retry",))
                click_rect(r,"group-retry")
                fresh=marker("group-fixture:retry:exact-failed-member")
                toggle=get("group-toggle",fresh,clip=(0,0,width,height))
                capture("member-actions-confirmed",{"toggle":toggle},("toggle",),("toggle",))
                # After the actual painted frame, require fresh live geometry
                # for a still-present control and no current retry rectangle.
                absence_start=len(lines())
                get("group-toggle",absence_start,clip=(0,0,width,height))
                need(rect("group-retry",absence_start) is None,"Retry control remained available after exact successful intent")
        except BaseException:
            # Preserve the actual failing frame, including a failed paint or
            # containment check, without replacing any successful originals.
            if app is not None and app.poll() is None and "window" in locals():
                try:
                    subprocess.run(["import","-window",window,str(root/f"{tag}-failure.png")],check=True,timeout=5)
                except Exception:
                    pass
            raise
        finally:
            if app is not None:
                app.terminate()
                try: app.wait(timeout=5)
                except subprocess.TimeoutExpired: app.kill();app.wait()
            wm.terminate()
            try: wm.wait(timeout=5)
            except subprocess.TimeoutExpired: wm.kill();wm.wait()
