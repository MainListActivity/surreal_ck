#!/usr/bin/env python3
"""Real X11 native UI, actual host locale, scoped synthetic adapters.
No credentials, network, production state, mock renderer or altered screenshots.
"""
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

binary, output, revision, locale, surface, width, height, *options = sys.argv[1:]
width, height = int(width), int(height)
assert locale in ("zh_CN.UTF-8", "en_US.UTF-8")
assert (width,height) in ((1180,760),(800,560),(1440,900),(390,844))
assert surface in ("shell","messages","contacts","files","file-index","file-transfer","meeting","group","account","settings","panels","member","assistant","activity")
assert all(v in ("--formal-failed","--formal-empty","--formal-unknown","--failed","--unknown","--old","--closed","--first-chat-meeting","--native-meeting","--new","--empty","--side","--first-chat","--locale-legacy-route","--locale-legacy-failed") for v in options)
language = "en" if locale.startswith("en_") else "zh"
root = Path(output); root.mkdir(parents=True, exist_ok=True)
tag = f"{language}-{width}x{height}-{surface}" + ("-"+"-".join(v[2:] for v in options) if options else "")
log = root / f"{tag}.log"
wm_log = root / f"{tag}-wm.log"

def need(ok, message):
    if not ok: raise AssertionError(message)
def run(*args):
    return subprocess.check_output([str(v) for v in args], text=True, stderr=subprocess.STDOUT).strip()
def xdo(*args): return run("xdotool", *args)
def rows(): return log.read_text(errors="replace").splitlines()
def poll(fn, message, n=125):
    for _ in range(n):
        result=fn()
        if result: return result
        time.sleep(.12)
    raise AssertionError(message)

with tempfile.TemporaryDirectory(prefix="locale-preview-") as profile:
    runtime=Path(profile)/"runtime"; runtime.mkdir(mode=0o700)
    env=dict(HOME=profile,PATH=os.environ["PATH"],DISPLAY=os.environ["DISPLAY"],XAUTHORITY=os.environ["XAUTHORITY"],XDG_RUNTIME_DIR=str(runtime),LANG=locale,LC_ALL=locale,GDK_BACKEND="x11",GDK_SCALE="1",GDK_DPI_SCALE="1",GSETTINGS_BACKEND="memory",GTK_USE_PORTAL="0",NO_AT_BRIDGE="1")
    with wm_log.open("wb") as wf, log.open("wb") as lf:
        wm = subprocess.Popen(["openbox","--sm-disable"],env=env,stdout=wf,stderr=wf)
        app = window = None
        try:
            def wm_ready():
                try:
                    check=run("xprop","-root","_NET_SUPPORTING_WM_CHECK")
                    m=re.search(r"0x[0-9a-fA-F]+",check)
                    return m and "Openbox" in run("xprop","-id",m.group(),"_NET_WM_NAME")
                except subprocess.CalledProcessError: return False
            poll(wm_ready,"isolated WM not ready")
            args=[binary,f"--surface={surface}","--language-from-host","--low-window-fixture"]
            if surface=="group": args += ["--group-control-fixture"]
            if surface=="file-transfer": args += ["--file-controls-fixture","--account-visual-fixture"]
            if surface=="account": args += ["--account-visual-fixture"]
            if surface=="activity" and any(o.startswith("--locale-legacy-") for o in options): args += ["--parallel"]
            args += options
            app=subprocess.Popen(args,env=env,stdout=lf,stderr=lf)
            def find_window():
                need(app.poll() is None,"actual fixture exited before producing a window")
                try:
                    ids=xdo("search","--onlyvisible","--all","--pid",app.pid,"--name","^Jiji locale fixture$").splitlines()
                    return ids[0] if len(ids)==1 else None
                except subprocess.CalledProcessError: return None
            window=poll(find_window,"unique native window not found")
            def geom():
                source=run("xwininfo","-id",window)
                return tuple(int(re.search(rf"{k}:\s*(\d+)",source).group(1)) for k in ("Width","Height"))
            xdo("windowsize",window,width,height); poll(lambda:geom()==(width,height),"actual requested size not reached")
            xdo("windowraise",window); run("timeout","8s","xdotool","windowactivate","--sync",window)
            def active():
                need(app.poll() is None,"fixture stopped")
                need(int(xdo("getwindowpid",window))==app.pid,"wrong PID")
                need(geom()==(width,height),"client dimensions changed")
                need(xdo("getactivewindow")==window and xdo("getwindowfocus")==window,"wrong active/focused window")
            active()
            host=poll(lambda:next((r for r in rows() if r.startswith("locale-fixture:host=")),None),"actual platform locale not observed")
            got=re.fullmatch(r"locale-fixture:host=([^:]+):english=(true|false)",host)
            need(got and got.group(1).lower().split("-")[0].split("_")[0]==language and got.group(2)==str(language=="en").lower(),f"actual UI language does not follow host: {host}")
            def rect(name):
                prefix=f"{'account-layout' if surface=='account' else 'low-window'}:bounds:{name}:{width}x{height}:"
                start=len(rows())
                def fresh():
                    samples=[tuple(map(float,r[len(prefix):].split(","))) for r in rows()[start:] if r.startswith(prefix)]
                    if len(samples)>=3 and samples[-3:]==[samples[-1]]*3 and min(samples[-1][2:])>0:
                        return samples[-1]
                return poll(fresh,f"no stable real geometry: {name}")
            def contained(r):
                x,y,w,h=r
                return x>=-.8 and y>=-.8 and x+w<=width+.8 and y+h<=height+.8
            def capture(scene, geometry={}):
                # This is a new acceptance, not a change to any old reference or
                # baseline wait. Preserve complete original PNG, not an image mock.
                active()
                path=root/f"{tag}-{scene}.png"
                subprocess.run(["import","-window",window,str(path)],check=True)
                active()
                raw=path.read_bytes()
                need(raw[:8]==b"\x89PNG\r\n\x1a\n" and struct.unpack(">II",raw[16:24])==(width,height),"wrong original dimensions")
                rgb=subprocess.check_output(["convert",str(path),"-alpha","off","-colorspace","sRGB","-depth","8","rgb:-"])
                need(len(rgb)==width*height*3,"wrong native pixel dimensions")
                # Dark content below the independent test marker, and within
                # every measured navigation hit area (including icon).
                need(sum(1 for i in range(width*min(height,40)*3,len(rgb),3) if max(rgb[i:i+3])<175)>=20,"unpainted native content")
                for name,r in geometry.items():
                    need(contained(r),f"clipped {name}: {r}")
                    x,y,w,h=r
                    ink=sum(1 for yy in range(max(0,round(y)),min(height,round(y+h))) for xx in range(max(0,round(x)),min(width,round(x+w))) if max(rgb[(yy*width+xx)*3:(yy*width+xx)*3+3])<175)
                    need(ink>=8,f"missing rendered control ink: {name}")
                    if scene in ("select-first","select-second") and name=="member":
                        # The real old member button's selected background is
                        # #ffefaa. Check the original pixels, not just an input event.
                        yellow=sum(1 for yy in range(max(0,round(y)),min(height,round(y+h))) for xx in range(max(0,round(x)),min(width,round(x+w))) if rgb[(yy*width+xx)*3:(yy*width+xx)*3+3]==b'\xff\xef\xaa')
                        need(yellow>=round(w*h*.25),f"old group member was not visibly selected: {name}, pixels={yellow}")
                latest=next(r for r in reversed(rows()) if r.startswith("locale-fixture:host="))
                painted_locale=re.fullmatch(r"locale-fixture:host=([^:]+):english=(true|false)",latest)
                need(painted_locale and painted_locale.group(1)==got.group(1),"host locale witness changed unexpectedly")
                row=dict(scene=tag+"-"+scene,revision=revision,hostLocale=locale,observedLocale=got.group(1),initialEnglish=got.group(2)=="true",renderEnglish=painted_locale.group(2)=="true",viewport=[width,height],synthetic=True,production=False,windowActive=True,dpr=1,bytes=len(raw),sha256=hashlib.sha256(raw).hexdigest(),rgbSha256=hashlib.sha256(rgb).hexdigest(),geometry=geometry)
                with (root/"manifest.jsonl").open("a") as m:m.write(json.dumps(row,ensure_ascii=False)+"\n")
            def click(name):
                r=rect(name); need(contained(r),f"clipped click target {name}: {r}")
                active(); need(rect(name)==r,f"target moved before actual click: {name}");active()
                x,y,w,h=r; center=(round(x+w/2),round(y+h/2))
                print(f"physical-click {tag} {name} bounds={r} center={center}",flush=True)
                xdo("mousemove","--window",window,*center);xdo("click",1)
            def portrait_thread_to_list(reopen=False):
                # The formal direct fixture starts in its existing real
                # mobile thread (not a fabricated list). Never measure or
                # click the hidden rail/row before its real BackToList action.
                capture("thread-before-navigation", {"back":rect("返回")})
                before=len(rows())
                click("返回")
                poll(lambda: "locale-route:BackToList" in rows()[before:], "actual current thread did not return to its list")
                if reopen:
                    before=len(rows())
                    click("direct-list-title")
                    poll(lambda: "locale-route:OpenConversation" in rows()[before:], "actual list row did not reopen the existing conversation")
                    # New, not stale, evidence of the current real thread.
                    need(contained(rect("返回")), "returned conversation header is clipped")
            def reveal(name, viewport):
                for _ in range(35):
                    r=rect(name); scroll=rect(viewport)
                    x,y,w,h=r; sx,sy,sw,sh=scroll
                    if contained(r) and x>=sx-.8 and y>=sy-.8 and x+w<=sx+sw+.8 and y+h<=sy+sh+.8:
                        return r
                    direction=4 if y<sy else 5
                    xdo("mousemove","--window",window,round(sx+sw/2),round(sy+sh/2))
                    xdo("click","--repeat",2,direction)
                raise AssertionError(f"cannot expose actual control {name} in {viewport}")
            nav_names=["消息","会议","通讯录","文件","设置"]
            if surface=="messages" and options==["--first-chat"]:
                poll(lambda:"locale-first-chat:visible=true:failed=false" in rows(),"new isolated first-chat profile did not show its notice")
                banner=rect("locale-first-chat-banner"); explanation=rect("locale-first-chat-explanation"); close=rect("locale-first-chat-close")
                bx,by,bw,bh=banner; ex,ey,ew,eh=explanation; cx,cy,cw,ch=close
                need(ex>=bx-.8 and ey>=by-.8 and ex+ew<=cx+.8 and ey+eh<=by+bh+.8 and cx+cw<=bx+bw+.8 and cy>=by-.8 and cy+ch<=by+bh+.8,"first-chat explanation/button clipped or overlapping")
                if width==390 and language=="en": need(eh>26,"long English first-chat notice did not actually wrap")
                before_row=rect("message-row")
                capture("first-chat-initial",{"explanation":explanation,"close":close,"message-row":before_row})
                click("locale-first-chat-close")
                poll(lambda:"locale-first-chat:visible=false:failed=false" in rows(),"actual notice dismissal not confirmed")
                marker=runtime/"jiji-locale-first-chat"/".local-chat-notice-dismissed"
                need(marker.is_file(),"actual isolated preference marker was not created")
                after_row=rect("message-row")
                need(abs((before_row[1]-after_row[1])-bh)<=.8 and abs((after_row[3]-before_row[3])-bh)<=.8,"actual layout did not reclaim the dismissed notice height")
                capture("first-chat-dismissed",{"message-row":after_row})
                # Launch the same real example a second time with the same
                # isolated runtime profile. No additional flags skip the notice.
                old_pid=app.pid; active(); app.terminate(); app.wait(timeout=8)
                start=len(rows()); app=subprocess.Popen(args,env=env,stdout=lf,stderr=lf)
                need(app.pid!=old_pid,"first-chat reopening did not launch a new process")
                window=poll(find_window,"reopened unique native window not found")
                xdo("windowsize",window,width,height); poll(lambda:geom()==(width,height),"reopened actual requested size not reached")
                xdo("windowraise",window);run("timeout","8s","xdotool","windowactivate","--sync",window);active()
                poll(lambda:"locale-first-chat:visible=false:failed=false" in rows()[start:],"reopened first-chat profile did not read its dismissal")
                poll(lambda:any(r.startswith("locale-fixture:host=") for r in rows()[start:]),"reopened actual locale missing")
                need(not any(r=="locale-first-chat:visible=true:failed=false" for r in rows()[start:]),"notice reappeared in original profile")
                reopened_row=rect("message-row")
                need(all(abs(a-b)<=.8 for a,b in zip(reopened_row,after_row)),"reopened profile did not preserve the dismissed layout")
                capture("first-chat-reopened",{"message-row":reopened_row})
            elif surface=="activity" and options in (["--locale-legacy-route"],["--locale-legacy-failed"]):
                click("locale-group-entry")
                capture("capability",{"back":rect("group-back"),"refresh":rect("group-refresh")})
                if options==["--locale-legacy-failed"]:
                    click("group-refresh")
                    poll(lambda:"locale-legacy:refresh=Failed" in rows(),"actual failed capability refresh not observed")
                    need(not any(r.startswith("locale-legacy:explicit-parallel-start") or r.startswith("chat-activity-fixture:join=") for r in rows()),"failed capability silently fell back")
                    capture("failed-after-refresh",{"back":rect("group-back"),"refresh":rect("group-refresh")})
                else:
                    need(not any(r.startswith("locale-legacy:explicit-parallel-start") for r in rows()),"unsupported capability silently started the old actor")
                    click("group-back");click("locale-legacy-group-filter");click("locale-legacy-settings-entry")
                    enable=reveal("locale-legacy-enable","locale-legacy-initial-scroll")
                    capture("explicit-legacy-enable",{"enable":enable})
                    click("locale-legacy-enable")
                    poll(lambda:"locale-legacy:explicit-parallel-start" in rows(),"actual explicit legacy mode action not observed")
                    connected=reveal("locale-legacy-connected-first","locale-legacy-scroll")
                    capture("connected-member",{"connection":connected})
                    member=reveal("locale-legacy-member-first","locale-legacy-scroll")
                    click("locale-legacy-member-first")
                    member=rect("locale-legacy-member-first")
                    capture("select-first",{"member":member})
                    member=reveal("locale-legacy-member-second","locale-legacy-scroll")
                    click("locale-legacy-member-second")
                    member=rect("locale-legacy-member-second")
                    capture("select-second",{"member":member})
                    create=reveal("locale-legacy-create","locale-legacy-scroll")
                    capture("create-or-join-confirmation",{"create":create})
                    click("locale-legacy-create")
                    poll(lambda:"chat-activity-fixture:join=example-member-0,example-member-1,example-member-3" in rows(),"actual old group request did not contain precisely selected members")
                    poll(lambda:"chat-activity-fixture:group=false:2:None:0" in rows(),"actual group must still await the other member's confirmation")
                    joined=reveal("locale-legacy-join","locale-legacy-scroll")
                    capture("joined-locally-awaiting-other",{"join":joined})
                    need(sum(r.startswith("chat-activity-fixture:join=") for r in rows())==1,"unexpected duplicate group request")
            elif surface in ("shell","messages","contacts","files","meeting") and (not options or options==["--native-meeting"]):
                if surface=="messages" and width<=820 and height>width:
                    portrait_thread_to_list()
                geometry={name:rect(name) for name in nav_names}
                label_probes=dict(zip(nav_names,("locale-label-messages","locale-label-meetings","locale-label-contacts","locale-label-files","locale-label-settings")))
                labels={}
                for name in nav_names if surface=="shell" else nav_names[:-1]:
                    label=rect(label_probes[name]); bounds=geometry[name]
                    x,y,w,h=label; bx,by,bw,bh=bounds
                    need(x>=bx-.8 and y>=by-.8 and x+w<=bx+bw+.8 and y+h<=by+bh+.8,f"translated label outside its actual button: {name}: {label} / {bounds}")
                    if language=="en":
                        need(h<=18.8,f"English navigation label is not one line: {name}: {label}")
                    labels[label_probes[name]]=label
                if surface=="messages" and language=="en":
                    search=rect("locale-search-unavailable-bar"); notice=rect("locale-search-unavailable-label")
                    x,y,w,h=notice; bx,by,bw,bh=search
                    need(x>=bx-.8 and y>=by-.8 and x+w<=bx+bw+.8 and y+h<=by+bh+.8 and h<=32.8,f"English unavailable-search text clipped or over two lines: {notice} / {search}")
                    labels["locale-search-unavailable-bar"]=search
                    labels["locale-search-unavailable-label"]=notice
                # Real measured controls must not overlap one another.
                for i,a in enumerate(nav_names):
                    x,y,w,h=geometry[a]
                    for b in nav_names[:i]:
                        bx,by,bw,bh=geometry[b]
                        need(min(x+w,bx+bw)-max(x,bx)<=.8 or min(y+h,by+bh)-max(y,by)<=.8,f"nav controls overlap: {a}/{b}")
                xdo("mousemove","--window",window,width-3,height-3)
                capture("initial",{**geometry,**labels})
                for name,route in [("会议","Meeting"),("通讯录","Members"),("文件","Files"),("消息","BackToList" if surface=="messages" else "Messages"),("设置","Settings")]:
                    before=len(rows());click(name)
                    expected=name if surface in ("shell","meeting") else route
                    poll(lambda: f"locale-route:{expected}" in rows()[before:],f"no actual route callback {expected}")
                # Last capture is the actual fixture state after settings click.
                capture("after-navigation")
                if surface=="meeting":
                    before=len(rows()); click("meeting-entry")
                    if options==["--native-meeting"]:
                        poll(lambda:any(r.startswith("meeting-fixture:prejoin=Some") for r in rows()[before:]),"actual isolated meeting prejoin did not open")
                        capture("prejoin")
                    else:
                        poll(lambda:any(r.startswith("meeting-fixture:web-route=") for r in rows()[before:]),"no synthetic browser route receipt")
                        capture("web-route")
            else:
                # Actual group language switch is a local control. Keep its
                # bit of form state across translation (do not send anything).
                if surface=="group":
                    r=rect("group-toggle")
                    capture("initial",{"group-toggle":r})
                    if not options:
                        def reveal(name):
                            for _ in range(24):
                                r=rect(name)
                                scroll=rect("group-scroll")
                                x,y,w,h=r; sx,sy,sw,sh=scroll
                                if contained(r) and x>=sx-.8 and y>=sy-.8 and x+w<=sx+sw+.8 and y+h<=sy+sh+.8:
                                    return
                                direction=4 if r[1]<scroll[1] else 5
                                xdo("mousemove","--window",window,round(scroll[0]+scroll[2]/2),round(scroll[1]+scroll[3]/2))
                                xdo("click","--repeat",2,direction)
                            raise AssertionError(f"cannot expose actual group control {name}")
                        reveal("group-name");click("group-name");xdo("type","--clearmodifiers","Fixture locale draft")
                        poll(lambda:any(r==f"locale-draft:kept=true:selected=0:english={str(language=='en').lower()}" for r in rows()),"original group form draft not retained")
                        reveal("group-language");click("group-language")
                        poll(lambda:any(r==f"locale-draft:kept=true:selected=0:english={str(language!='en').lower()}" for r in rows()),"language change remounted or lost draft")
                        reveal("group-language")
                        language_control=rect("group-language")
                        xdo("mousemove","--window",window,width-3,height-3)
                        capture("after-existing-language-switch",{"group-language":language_control})
                        need(not any(r.startswith("group-fixture:create:") or r.startswith("group-fixture:send:") for r in rows()),"unexpected actual group action")
                elif surface in ("panels","assistant") or (surface=="file-index" and "--side" in options):
                    if width<=820 and height>width:
                        portrait_thread_to_list(reopen=True)
                    if surface=="assistant":
                        click("问问吉吉"); time.sleep(.35); capture("assistant-dialog",{"close":rect("关闭问问吉吉")})
                        click("关闭问问吉吉")
                        click("表情"); time.sleep(.35); capture("emoji-menu"); xdo("key","Escape")
                        click("提及成员"); time.sleep(.35); capture("mention-menu"); xdo("key","Escape")
                        click("发送方式"); time.sleep(.35); capture("send-mode-menu"); xdo("key","Escape")
                        need(not any("assistant-dialog-fixture:unexpected-command" in r for r in rows()),"unexpected real send or tool command")
                    else:
                        if surface=="panels":
                            click("查找聊天记录"); time.sleep(.35); capture("history",{"close":rect("关闭侧栏")})
                            click("关闭侧栏")
                        click("会话详情"); capture("details",{"files":rect("会话文件")})
                        click("会话文件")
                        if surface=="file-index":
                            poll(lambda:any(r=="file-index-fixture:scope=conversation,query=,rows=2,failure=false" for r in rows()),"missing actual isolated conversation index receipt")
                        time.sleep(.35); capture("conversation-files",{"close":rect("关闭侧栏")})
                elif surface=="member":
                    if "--new" in options:
                        click("新建会话"); time.sleep(.35); capture("new-conversation")
                    else:
                        click("locale-member-profile")
                        poll(lambda:any(r=="member-dialog-fixture:open=profile:example-member-1" for r in rows()),"actual member profile intent not observed")
                        time.sleep(.35);capture("profile")
                elif surface=="settings":
                    click("设置")
                    capture("settings-dialog",{"about":rect("关于吉吉协作")})
                    click("关于吉吉协作")
                    capture("about-dialog",{"diagnostics":rect("开发者诊断")})
                    click("开发者诊断")
                    time.sleep(.35)
                    capture("diagnostics-dialog")
                elif surface=="account":
                    name="清除当前账号全部本机记录"
                    for _ in range(24):
                        bounds=rect(name)
                        if contained(bounds): break
                        xdo("mousemove","--window",window,width//2,height//2)
                        xdo("click","--repeat",2,5 if bounds[1]>0 else 4)
                    click(name)
                    capture("confirmation",{"confirm":rect("确认永久清除"),"cancel":rect("取消")})
                    click("取消")
                    rect(name)
                    counts=[r for r in rows() if r.startswith("account-layout:commands:")]
                    need(counts and counts[-1]=="account-layout:commands:0:0:0:0","cancel was not a zero-command action")
                    capture("after-cancel")
                else:
                    # The actual adapter produces the context/empty state; the
                    # matching Headless tests verify semantics. For the index,
                    # wait for the actual synthetic actor's authoritative read.
                    if surface=="file-index":
                        count=0 if ("--empty" in options or "--failed" in options) else 2
                        failure=str("--failed" in options).lower()
                        wanted=f"file-index-fixture:scope=workspace,query=,rows={count},failure={failure}"
                        poll(lambda:wanted in rows(),"missing actual isolated workspace index receipt")
                    time.sleep(.7)
                    xdo("mousemove","--window",window,width-3,height-3)
                    capture("initial")
        except Exception:
            if window and app and app.poll() is None:
                failure=root/f"{tag}-failed-original.png"
                try:
                    active()
                    subprocess.run(["import","-window",window,str(failure)],check=True)
                    active()
                    raw=failure.read_bytes()
                    need(raw[:8]==b"\x89PNG\r\n\x1a\n" and struct.unpack(">II",raw[16:24])==(width,height),"failed original dimensions mismatch")
                except Exception:
                    failure.unlink(missing_ok=True)
            raise
        finally:
            for process in (app,wm):
                if process is not None and process.poll() is None:
                    process.terminate()
                    try: process.wait(timeout=5)
                    except subprocess.TimeoutExpired: process.kill(); process.wait()
