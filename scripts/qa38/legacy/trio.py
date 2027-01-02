"""Run on disposable isolated Linux desktops. No app hooks or synthetic UI."""
import json, os, subprocess, sys, time, traceback
from pathlib import Path
from types import SimpleNamespace
import desktop as d

role=sys.argv[1]
legacy=os.environ["MODE"] in ("legacy","legacygroup")
team="ab" if os.environ["MODE"]=="legacy" else "abc"
root=Path(os.environ["RUNNER_TEMP"])/"group38"
out=Path("evidence")/os.environ["MODE"]/role
out.mkdir(parents=True)
d.require(role in team and len(role)==1 and os.environ["RUNNER_ENVIRONMENT"]=="github-hosted","runner")
acct=json.loads(Path(os.environ.pop("JIJI_FIXTURE_FILE")).read_text())
d.require(acct["email"]==f"qa-jiji-016-group38-{role}@qa.maplayer.top","fixture")
d.args=SimpleNamespace(evidence=out)
d.group=False
gui=d.gui
clock=time.monotonic
seq=0
def flag(key,r):
    return root/f"{os.environ['MODE']}-{team}-{key}-{r}"
def guard():
    if any(flag("failed",r).exists() for r in team): raise RuntimeError("peer stopped")
d.group_peer_guard=guard
def mark(key):
    flag(key,role).touch(exist_ok=False)
    with (out/"events.jsonl").open("a") as f:
        print(json.dumps(dict(t=clock(),event=key)),file=f)
def await_all(key,roles,limit=300):
    end=clock()+limit
    while not all(flag(key,r).exists() for r in roles):
        guard()
        if clock()>end: raise TimeoutError(key)
        time.sleep(.25)
def barrier(key,roles=None):
    mark(key)
    await_all(key,roles or team)
def shot(s,key):
    global seq
    seq+=1
    name=f"{seq:02}-{key}"
    s.save(name)
    d.require((out/(name+".png")).is_file(),"capture")
    mark(name)
def screen(*labels,timeout=55,scroll=False,avoid=(),key=None):
    end=clock()+timeout
    i=0
    while clock()<end:
        guard()
        time.sleep(.7)
        s=d.Screen()
        if all(s.find(k) for k in labels) and not any(s.find(k) for k in avoid):
            if key:shot(s,key)
            return s
        if scroll and i%2==1:gui.scroll(-4 if i%16<9 else 4,x=820,y=630)
        i+=1
    raise TimeoutError(key or labels[0])
def click(label,**kw):
    screen(label,**kw).click(label)
    time.sleep(.8)
def start(phase):
    global proc
    d.phase=phase
    d.stage="login"
    proc=subprocess.Popen([str(exe)],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
    d.current_pid=proc.pid
    await_all(phase+"-auth",team[:team.index(role)])
    with d.sync_playwright() as pw:d.authenticate(pw,None,dict(email=acct["email"],password=acct["pass"]))
    mark(phase+"-auth")
    d.stage="workspace"
    for _ in range(36):
        time.sleep(1)
        s=d.Screen()
        if s.find("进入此工作区"):
            if s.find("正在切换"):continue
            if s.find("验收a"):s.click("进入此工作区","验收a")
            elif role=="a":s.click("进入此工作区")
            time.sleep(3)
        elif s.find("加密保存在") or s.find("更早版本"):
            s.click("关闭")
        elif s.find("关闭账号面板"):s.click("关闭账号面板")
        elif s.find("消息") and (s.find("群聊") or s.find("打开连接设置") or s.find("连接团队会话")):
            shot(s,phase+"-workspace")
            break
    else:raise TimeoutError("workspace")
    d.stage="group"
    if not legacy:
        if s.find("关闭连接设置"):s.click("关闭连接设置")
        s=screen("群聊")
        hits=[(x,y) for x,y in s.matches("群聊") if x<gui.size().width*.55]
        d.require(hits,"group entry")
        gui.click(*min(hits,key=lambda p:p[1]))
        settings()
def stop():
    if proc.poll() is None:
        proc.terminate()
        proc.wait(15)
def settings():
    time.sleep(1)
    s=d.Screen()
    if s.find("建群与邀请设置"):s.click("建群与邀请设置")
    screen("刷新群聊状态",scroll=True)
def open_room(room):
    s=d.Screen()
    if s.find("查看群聊"):s.click("查看群聊");time.sleep(1)
    s=screen(room)
    hits=list(s.matches(room))
    gui.click(*min(hits))
    time.sleep(1)
def send(code):
    s=screen(d.COMPOSE)
    s.click(d.COMPOSE)
    gui.write(code,interval=.09)
    gui.press("enter")
    mark("sent-"+code)
def invite(room,choice=None):
    if role=="a":
        click("刷新群聊状态",scroll=True)
        time.sleep(2)
        click("群聊名称",scroll=True)
        gui.hotkey("ctrl","a")
        gui.write(room,interval=.1)
        for r in "bc":
            s=screen("验收"+r,"近期在线",scroll=True)
            s.click("验收"+r)
        s=screen("已选2位成员","创建群聊",scroll=True,key=room+"-roster")
        s.click("创建群聊")
        mark(room+"-created")
    else:
        await_all(room+"-created","a")
        s=screen(room,"加入群聊","拒绝",scroll=True,timeout=75,key=room+"-invite")
        if choice:
            s.click(choice)
            mark(room+"-decision")
            time.sleep(2)
            shot(d.Screen(),room+"-after")
def history(key):
    codes=["761351","862462","963573"]
    if role!="c":codes.append("472584")
    screen(*codes,avoid=["472584"] if role=="c" else [],key=key,timeout=70)
def group_test():
    start("new")
    barrier("ready")
    main="38161"
    invite(main,"加入群聊" if role=="b" else None)
    if role in "ab":
        open_room(main)
        screen("已连接1位成员",key="partial-ready")
        if role=="a":send("472584")
        screen("472584",key="partial")
        barrier("early","ab")
    if role=="c":
        await_all("early","ab",105)
        s=screen(main,"加入群聊",scroll=True)
        s.click("加入群聊")
        mark(main+"-decision")
        time.sleep(2)
        open_room(main)
    screen("已连接2位成员",timeout=90,key="all-online")
    barrier("connected")
    for r,code in zip(team,["761351","862462","963573"]):
        if role==r:send(code)
        screen(code,key="seen-"+code)
        barrier("seen-"+code)
    history("three")
    barrier("complete")
    if role=="c":
        stop()
        mark("offline")
        await_all("survivors","ab")
    else:
        await_all("offline","c")
        time.sleep(65)
        screen("已连接1位成员",key="c-offline",timeout=65)
        if role=="b":send("584695")
        screen("584695",key="offline-message")
        barrier("survivors","ab")
        stop()
    barrier("terminated")
    start("restart")
    for _ in range(12):
        s=d.Screen()
        if s.find("读取本机群聊记录"):
            shot(s,"before-local-read")
            s.click("读取本机群聊记录")
            time.sleep(2)
            break
        if s.find(main):break
        gui.scroll(-4,x=820,y=630)
        time.sleep(.6)
    open_room(main)
    history("restart-history")
    if role=="c":
        screen("761351","862462","963573",avoid=["584695","472584"],key="no-replay")
    else:screen("584695",key="restart-offline-message")
    settings()
    barrier("restored")
    for room,choice,state in [("38162","拒绝","已拒绝"),("38163",None,"邀请已超时")]:
        invite(room,"加入群聊" if role=="b" else choice)
        if role!="c":
            open_room(room)
            screen("已连接1位成员",timeout=88)
            if role=="b":send("9"+room)
            screen("9"+room,key=room+"-pair")
            settings()
        if role=="c" and not choice:shot(d.Screen(),"pending-timeout")
        if not choice:
            # Start from a real invite observation, never shorten the server TTL.
            time.sleep(125)
        if role=="a":
            screen(room,state,scroll=True,timeout=80,key=room+"-status")
        elif role=="c":
            screen("当前无待确认",avoid=["加入群聊","9"+room],scroll=True,timeout=80,key=room+"-no-access")
        barrier(room+"-done")
def settings_from_home():
    s=d.Screen()
    if s.find("打开连接设置"):s.click("打开连接设置")
    s=screen("连接设置",timeout=35)
    if s.find("收到的邀请") and s.find("新建会话"):
        s.click("收到的邀请")
    elif s.find("新建会话"):
        # Use the settings link inside the foreground dialog, never its dimmed background.
        hits=[(x,y) for x,y in s.matches("连接设置") if y<gui.size().height/2]
        d.require(len(hits)==1,"single settings link")
        gui.click(*hits[0])
    time.sleep(1)
    screen("连接团队会话",avoid=["新建会话"],key="settings")
def invite_target(s):
    # Adjacent buttons touch vertically. Find the labelled row first, then
    # verify its enabled yellow button on the right, excluding the caption.
    from PIL import ImageChops
    labels=list(s.matches("吉吉验收B"))
    if len(labels)!=1:return None
    x,y=labels[0]
    w,h=s.image.size
    if not (0<x<w//2 and 12<y<h-12):return None
    r,g,b=s.image.convert("RGB").crop((w//2,y-4,w,y+5)).split()
    mask=ImageChops.multiply(r.point(lambda v:255 if v>236 else 0),b.point(lambda v:255 if v<110 else 0))
    mask=ImageChops.multiply(mask,g.point(lambda v:255 if 180<v<240 else 0))
    box=mask.getbbox()
    if box and 75<=box[2]-box[0]<=135:
        return w//2+(box[0]+box[2])//2,y
def invite_b():
    for _ in range(8):
        s=d.Screen()
        hit=invite_target(s)
        if hit:
            shot(s,'offer-b')
            gui.click(*hit)
            return
        time.sleep(1)
    raise RuntimeError('no unique B invite')
def direct_target(s):
    hits=list(s.matches("新增成员连接直连"))
    if not hits:hits=sorted(s.matches("新增成员连接"))
    return min(hits) if hits else None
def direct_button(press):
    for _ in range(18):
        s=d.Screen()
        hit=direct_target(s)
        if hit:
            if press:gui.click(*hit)
            return s
        time.sleep(1)
    raise RuntimeError("direct button")
def listener_ready(s):
    # The far-right invitation rows become enabled only after connection.
    from PIL import ImageChops
    r,g,b=s.image.convert("RGB").split()
    w,h=r.size
    mask=ImageChops.multiply(r.point(lambda v:255 if v>236 else 0),b.point(lambda v:255 if v<110 else 0))
    mask=ImageChops.multiply(mask,g.point(lambda v:255 if 180<v<240 else 0))
    box=mask.crop((int(w*.7),int(h*.32),w,int(h*.45))).getbbox()
    return bool(box and 75<=box[2]-box[0]<=135 and box[3]-box[1]>=30)
def invitation_hit(image,confirm):
    # The installed 0.1.5 Linux client draws one gold button under the
    # invitation, and a pair (accept, reject) below it once selected.
    from PIL import ImageChops
    r,g,b=image.convert("RGB").split()
    mask=ImageChops.multiply(r.point(lambda v:255 if v>236 else 0),b.point(lambda v:255 if v<110 else 0))
    mask=ImageChops.multiply(mask,g.point(lambda v:255 if 180<v<240 else 0))
    w,h=image.size
    def runs(bits):
        start=None
        for i,v in enumerate([*bits,0]):
            if v and start is None:start=i
            if not v and start is not None:
                yield start,i
                start=None
    left=mask.crop((0,0,w//2,h))
    details=[]
    pairs=[]
    for y,end in runs(left.getprojection()[1]):
        if not 29<=end-y<=36:continue
        buttons=[(l,r) for l,r in runs(left.crop((0,y,w//2,end)).getprojection()[0]) if 109<=r-l<=123]
        if len(buttons)==1:
            details.append((sum(buttons[0])//2,(y+end)//2))
        if len(buttons)==2 and 4<=buttons[1][0]-buttons[0][1]<=15:
            pairs.append((sum(buttons[0])//2,(y+end)//2))
    if len(details)!=1 or details[0][1]<h*.42:return None
    if not confirm:return details[0]
    if len(pairs)==1 and abs(details[0][0]-pairs[0][0])<5 and pairs[0][1]>details[0][1]:
        return pairs[0]
def choose_invitation(confirm):
    end=clock()+(45 if confirm else 150)
    sample=clock()+20
    while clock()<end:
        guard()
        s=d.Screen()
        hit=invitation_hit(s.image,confirm)
        if hit:
            shot(s,'old-confirm' if confirm else 'old-invitation')
            if confirm:
                d.require(s.find("验收a") or s.find("group38a") or s.find("吉吉验收A"),"verified A")
            gui.click(*hit)
            return
        if clock()>=sample:
            shot(s,'waiting-for-confirm' if confirm else 'waiting-for-invite')
            sample=clock()+30
        time.sleep(.35)
    raise TimeoutError('confirmation' if confirm else 'invitation')
def control():
    start("new")
    barrier("ready")
    settings_from_home()
    click("连接团队会话")
    for _ in range(16):
        s=d.Screen()
        if listener_ready(s):
            shot(s,"listening")
            break
        time.sleep(.5)
    else:raise TimeoutError("no enabled invitation row")
    barrier("listening")
    if role=="a":
        time.sleep(12)
        invite_b()
        time.sleep(5)
        shot(d.Screen(),"after-click")
    else:
        choose_invitation(False)
        choose_invitation(True)
        mark("accepted")
    await_all("accepted","b",180)
    time.sleep(7)
    s=d.Screen()
    shot(s,"after-accept")
    if s.find("关闭连接设置"):s.click("关闭连接设置")
    d.stage="exchange"
    screen(d.COMPOSE,timeout=125,key="composing")
    barrier("connected")
    send("763421" if role=="a" else "825631")
    time.sleep(4)
    shot(d.Screen(),"after-send")
    screen("763421","825631",key="old-both",timeout=90)
    barrier("old-visible")
def legacy_group():
    start("new")
    settings_from_home()
    Screen,wait,require,COMPOSE=d.Screen,d.wait,d.require,d.COMPOSE
    def press_text(text, seconds=60):
        wait(text,seconds,True).click(text)
    win=subprocess.check_output(["xdotool","getactivewindow"]).strip()
    subprocess.run(["xdotool","windowmove",win,"60","25","windowsize",win,"1260","1490"],check=True)
    time.sleep(3)
    wait("启用多会话",30,True).click("启用多会话")
    direct_button(False).save("parallel")
    barrier("online")
    used=False
    for pair in ("ab","ac","bc"):
        if role in pair:
            if used:direct_button(True)
            used=True
        barrier("ready"+pair)
        time.sleep(6)
        if role==pair[0]:
            screen=Screen()
            screen.save("offer-"+pair)
            dest=pair[1]
            offers=list(screen.matches("邀请吉吉验收"+dest))
            require(len(offers)==1,"unique invite")
            gui.click(*offers[0])
        if role==pair[1]:press_text("接受邀请",75)
        barrier("paired"+pair)
        time.sleep(9)
        Screen().save("link-"+pair)
    if role=="a":
        for dest in "bc":
            s=Screen()
            top=s.find("创建在线群聊")
            bottom=s.find("创建或加入群聊")
            require(top and bottom,"roster")
            pts=[p for k in ("验收"+dest,"group38"+dest) for p in s.matches(k) if top[1]<p[1]<bottom[1]]
            require(pts,"member")
            gui.click(*pts[0]);time.sleep(2)
        press_text("创建或加入群聊")
    else:
        for _ in range(40):
            s=Screen()
            hits=list(s.matches("加入群聊"))
            if len(hits)>=2:
                gui.click(*max(hits,key=lambda p:p[1]))
                break
            time.sleep(1)
        else:raise RuntimeError("missing distinct join button")
    barrier("joined")
    time.sleep(8)
    press_text("关闭连接设置")
    s=Screen();s.save("sessions")
    groups=[p for p in s.matches("在线群聊") if p[0]<gui.size().width*.42]
    if groups:gui.click(*groups[0])
    d.stage="exchange"
    s=wait(COMPOSE);s.save("room")
    barrier("room")
    messages=dict(zip("abc",["3612345678","4712345678","5812345678"]))
    s.click(COMPOSE);gui.write(messages[role],interval=.12);time.sleep(2);gui.press("enter")
    time.sleep(15)
    s=Screen();s.save("three")
    hits=[bool(s.find(x)) for x in messages.values()]
    print("GROUP",role,hits,flush=True)
    require(all(hits) and not s.find("发送失败"),"group delivery")
    barrier("delivered")


proc=None
try:
    digest="33b9e7bc1fe93b2c3a66599974b33afbb1c10b50139fe4249bcdd0a16a120a5e" if legacy else os.environ["CANDIDATE_SHA256"]
    where=out.resolve().parent.parent.parent/("installed-"+os.environ["MODE"]+role)
    where.mkdir()
    exe=d.install(Path("old" if legacy else "packages"),where,digest)
    mark("verified-"+digest)
    if os.environ["MODE"]=="legacygroup":legacy_group()
    elif legacy:control()
    else:group_test()
    mark("finished")
except Exception as e:
    flag("failed",role).touch()
    print("STOP",team,role,type(e).__name__,[x.lineno for x in traceback.extract_tb(e.__traceback__) if x.filename==__file__],flush=True)
    if getattr(d,"stage","")=="group":d.Screen().save("stop")
    sys.exit(1)
finally:
    if proc:stop()
