#!/usr/bin/env python3
"""Actual native X11 clicks, full original screenshots and geometry in a synthetic profile.
This fixture actor never authenticates, starts WebRTC, or contacts production."""
import hashlib
import json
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
def lines(): return log.read_text(errors="replace").splitlines()
def poll(fun,reason,tries=100):
    for _ in range(tries):
        value=fun()
        if value: return value
        time.sleep(.15)
    raise AssertionError(reason)

def marker(name):
    return poll(lambda:lines().count(name)==1,f"Missing unique actual fixture intent: {name}")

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
            def rect(name,start=0):
                prefix=f"low-window:bounds:{name}:{width}x{height}:"
                rows=[r[len(prefix):] for r in lines()[start:] if r.startswith(prefix)]
                if not rows:return None
                bounds=tuple(map(float,rows[-1].split(",")))
                return bounds if bounds[2]>0 and bounds[3]>0 else None
            def fits(r,clip):
                x,y,w,h=r;cx,cy,cw,ch=clip
                return x>=cx-.8 and y>=cy-.8 and x+w<=cx+cw+.8 and y+h<=cy+ch+.8
            def get(name,start=0,clip=None):
                r=poll(lambda:rect(name,start),f"Missing real geometry {name}")
                if clip is not None: need(fits(r,clip),f"Clipped {name}: {r} vs {clip}")
                return r
            def scroll_to(name,start=0):
                clip=get("group-scroll",start)
                need(fits(clip,(0,0,width,height)),"Group scroll viewport overflows window")
                x,y,w,h=clip
                for _ in range(36):
                    r=rect(name,start)
                    if r and fits(r,clip):
                        need(r[3]>=43.2,f"Hit area too small: {name} {r}")
                        return r
                    # Geometry may not be mounted until it enters the view.
                    # Scroll using a real wheel, never invoke an intent directly.
                    direction=4 if r and r[1]<y else 5
                    xdo("mousemove","--window",window,round(x+w/2),round(y+h/2))
                    xdo("click","--repeat","2",direction)
                    time.sleep(.25)
                raise AssertionError(f"Cannot reveal {name}: {rect(name,start)} / {clip}")
            def preferences_geometry(start):
                scroll_to("group-pin",start)
                scroll_to("group-mute",start)
                clip=get("group-scroll",start)
                # Prove both complete controls in this same captured frame,
                # not two different scroll positions.
                return {"pin":get("group-pin",start,clip),"mute":get("group-mute",start,clip)}
            def click_rect(r):
                require_active()
                need(fits(r,(0,0,width,height)),"Click target outside actual viewport")
                x,y,w,h=r
                # Focus and click actual control center, not a synthetic event.
                xdo("mousemove","--window",window,round(x+w/2),round(y+h/2))
                xdo("click",1)
            def capture(scene,geometry=None):
                require_active()
                path=root/f"{tag}-{scene}.png"
                subprocess.run(["import","-window",window,str(path)],check=True)
                raw=path.read_bytes()
                need(raw[:8]==b"\x89PNG\r\n\x1a\n" and struct.unpack(">II",raw[16:24])==(width,height),"Original PNG geometry mismatch")
                row={"scene":f"{tag}-{scene}","revision":revision,"language":language,"mode":mode,
                     "viewport":[width,height],"synthetic":True,"production":False,"windowActive":True,
                     "dpr":1,"bytes":len(raw),"sha256":hashlib.sha256(raw).hexdigest(),"geometry":geometry or {}}
                with (root/"manifest.jsonl").open("a") as m: m.write(json.dumps(row,ensure_ascii=False)+"\n")
            require_active()
            get("group-scroll")
            capture("setup")
            if mode!="supported":
                need(rect("group-create") is None,"Create control appeared for unavailable contract")
                click_rect(scroll_to("group-refresh"))
                marker("group-fixture:refresh:capability-preserved")
                need(rect("group-create") is None,"Refresh incorrectly exposes creation")
                capture("refreshed")
            else:
                for name in ["group-name","group-member-b","group-member-c","group-member-e"]:
                    r=scroll_to(name)
                    click_rect(r)
                    if name=="group-name": xdo("type","--clearmodifiers","Fixture group")
                r=scroll_to("group-create")
                capture("create-visible",{"create":r})
                click_rect(r)
                marker("group-fixture:create:exact-name-two-online-members-once")
                input_rect=get("composer-input",clip=(0,0,width,height))
                need(input_rect[3]>=43.2,"Actual group composer too small")
                capture("created-thread",{"input":input_rect})
                click_rect(input_rect)
                xdo("type","--clearmodifiers","Fixture message")
                xdo("key","--clearmodifiers","Return")
                marker("group-fixture:send:exact-draft-once")
                capture("actual-intent-receipt")
                start=len(lines())
                click_rect(get("group-toggle",clip=(0,0,width,height)))
                pin=scroll_to("group-pin",start)
                click_rect(pin)
                marker("group-fixture:pin:true:exact-created-group")
                mute=scroll_to("group-mute",start)
                click_rect(mute)
                marker("group-fixture:mute:true:exact-created-group")
                marker("group-fixture:preference-readback:true:true:steps=2")
                capture("preferences-on",preferences_geometry(start))
                click_rect(scroll_to("group-pin",start))
                marker("group-fixture:pin:false:exact-created-group")
                click_rect(scroll_to("group-mute",start))
                marker("group-fixture:mute:false:exact-created-group")
                marker("group-fixture:preference-readback:false:false:steps=4")
                capture("preferences-off",preferences_geometry(start))
                r=scroll_to("group-join",start)
                capture("invitation-visible",{"join":r})
                click_rect(r)
                marker("group-fixture:join:exact-invitation-once")
                join_start=lines().index("group-fixture:join:exact-invitation-once")+1
                joined_input=get("composer-input",join_start,clip=(0,0,width,height))
                capture("joined-thread",{"input":joined_input})
                start=len(lines())
                click_rect(get("group-toggle",clip=(0,0,width,height)))
                r=scroll_to("group-revoke",start)
                capture("member-waiting-and-failure",{"withdraw":r})
                click_rect(r)
                marker("group-fixture:revoke:exact-pending-member")
                r=scroll_to("group-retry",start)
                capture("failed-member-action",{"retry":r})
                click_rect(r)
                marker("group-fixture:retry:exact-failed-member")
                capture("member-actions-confirmed")
        finally:
            if app is not None:
                app.terminate()
                try: app.wait(timeout=5)
                except subprocess.TimeoutExpired: app.kill();app.wait()
            wm.terminate()
            try: wm.wait(timeout=5)
            except subprocess.TimeoutExpired: wm.kill();wm.wait()
