"""Run only on isolated Linux virtual desktops with synthetic identities."""
import os, re, time, json, subprocess, sys, threading, shutil, traceback
from pathlib import Path
from urllib.parse import urlsplit
from playwright.sync_api import sync_playwright
role=sys.argv[1]
assert role in ('a','b','c') and os.environ.get('RUNNER_ENVIRONMENT')=='github-hosted'
mode=os.environ['JIJI_MODE']
assert mode=='group' or (mode=='echo' and role=='b')
base=Path(os.environ['RUNNER_TEMP'])
fixture=json.loads((base/'fixtures'/role).read_text())
assert fixture['email']==f'qa-jiji-016-group38-{role}@qa.maplayer.top'
account=dict(email=fixture['email'],password=fixture['pass'])
cross=sys.platform in ('win32','darwin')
appenv=dict(os.environ,JIJI_QA38='isolated')
trial=os.environ.get('JIJI_TRIAL','3')
if cross:
    base=base/('trial-'+trial)
    home=base/('client-'+role)
    home.mkdir(mode=0o700)
    os.environ['JIJI_TEST_PROFILE']=str(home/'browser')
    request=home/'request'
    appenv.update(JIJI_BROWSER_REQUEST=str(request),JIJI_DATA=str(home))
    if sys.platform=='darwin':
        bundle=home/'吉吉.app'
        subprocess.run(['ditto','probe.app',bundle],check=True)
        subprocess.run(['codesign','--verify','--strict',bundle],check=True)
        binary=bundle/'Contents/MacOS/surreal-collaboration'
    else:
        binary=home/'Jiji.exe'
        shutil.copy2('probe.exe',binary)
else:
    binary=Path.home()/'Jiji'
def require(ok,msg):
    if not ok: raise RuntimeError(msg)
def out(*args):
    print(round(time.monotonic(),3),phase,role,*args,flush=True)
def mark(tag,who=role):
    return base/f'{phase}-{tag}-{who}'
def check():
    require(proc.poll() is None and not (base/'abort').exists(),'peer or client stopped')
def barrier(tag,roles='abc',timeout=240):
    mark(tag).touch()
    until=time.monotonic()+timeout
    while not all(mark(tag,x).exists() for x in roles):
        require(time.monotonic()<until and not (base/'abort').exists(),'barrier')
        time.sleep(.2)
def watch(stream):
    for line in stream:
        if re.fullmatch(r'QA38 (?:seats [0-9]+|joined|offering|answering|posted|connected|receipt|poll_error [A-Za-z]+|sync_conflict|link_closed|fault [A-Za-z]+|same_second|leases [0-9]+ [0-9]+|stale_edges [0-9]+|started|signed|listener A|transport_ready|restore_ok|restore_failed|state (?:none|other|A|B|C) [A-Za-z]+ [0-9]+ [0-9]+|group (?:true|false)(?: (?:true|false|[0-9]+)){9})\n',line):
            item=line[5:].strip()
            if not item.startswith('group ') or not events or events[-1]!=item: out(item)
            events.append(item)
def wait(pattern,start=0,timeout=110):
    until=time.monotonic()+timeout
    while time.monotonic()<until:
        for item in events[start:]:
            if re.fullmatch(pattern,item): return item
        if proc.poll() is not None or (base/'abort').exists(): break
        time.sleep(.15)
    out('not observed',pattern)
    raise RuntimeError('state')
def cmd(action):
    pos=len(events)
    if action!='echo' and not action.startswith('poll:'):out('action',action.split(':')[-1] if ':' in action else action)
    proc.stdin.write(action+'\n')
    proc.stdin.flush()
    return pos

def authenticate(pw, profile, account):
    global stage
    stage = "browser-start"
    if cross or sys.platform=="linux":
        import select
        from urllib.parse import parse_qs
        require(phase in ("new","restart","old","old_restart","reboot","group","seed","direct","switch"),"isolated browser phase")
        if not cross: (Path.home()/"current-browser-profile").write_text(phase)
        browser_profile=Path(os.environ["JIJI_TEST_PROFILE"]+"-"+phase)
        require(not browser_profile.exists(),"fresh phase browser profile required")
        stage = "open-system-browser"
        if cross:
            cmd('login')
            until=time.monotonic()+60
            while not request.exists():
                check()
                require(time.monotonic()<until,'browser request')
                time.sleep(.15)
            url=request.read_text()
            request.unlink()
        else:
            fd = os.open(Path.home() / "launch.fifo", os.O_RDWR | os.O_NONBLOCK)
            try:
                cmd("login")
                require(select.select([fd], [], [], 40)[0], "missing browser request")
                url = os.read(fd, 16384).decode().strip()
            finally:
                os.close(fd)
        dest = urlsplit(url)
        require(dest.scheme == "https" and dest.netloc == "o.maplayer.top" and
                parse_qs(dest.query).get("redirect_uri") == ["http://127.0.0.1:43123/auth/callback"], "issuer")
        stage = "issuer-request"
        # A persistent context opens a foreground tab. Capture the app request first.
        context = pw.chromium.launch_persistent_context(
            str(browser_profile), channel="chrome",headless=cross,locale="zh-CN",args=["--no-first-run"])
        browser = context
        page = context.new_page()
        response = page.goto(url, wait_until="domcontentloaded")
        print("IdP HTTP", response.status, flush=True)
    stage = "issuer-page"
    def trusted():
        target = urlsplit(page.url)
        return (target.scheme == "https" and target.netloc == "auth.maplayer.top"
                and target.path == "/login/ck")
    page.wait_for_url(re.compile(r"^https://auth\.maplayer\.top/login/ck(?:[?#]|$)"),
                      timeout=45000, wait_until="domcontentloaded")
    for kind, selector in (("email", 'input[autocomplete="username"]'), ("password", 'input[type=password]')):
        field = page.locator(selector + ':visible')
        field.wait_for()
        require(trusted(), "issuer")
        field.press_sequentially(account[kind])
    require(trusted(), "submit issuer")
    stage = "loopback"
    with page.expect_request(lambda r: r.url.split("?")[0] == "http://127.0.0.1:43123/auth/callback",
                             timeout=90000) as returned:
        page.locator('button[type=submit]:visible').click()
    require(returned.value.response() is not None, "loopback not delivered")
    if not page.is_closed():
        page.close()
    browser.close()

from types import SimpleNamespace
def observe(case, predicate, timeout=90):
    until=time.monotonic()+timeout
    while time.monotonic()<until:
        check()
        pos=cmd('poll:'+case)
        limit=time.monotonic()+.45
        while time.monotonic()<limit and not any(x.startswith('group ') for x in events[pos:]):
            time.sleep(.025)
        for item in events[pos:]:
            if item.startswith('group '):
                fields=item.split()[1:]
                values=[int(x) if x.isdigit() else x=='true' for x in fields]
                snap=SimpleNamespace(**dict(zip('supported online invite room links mask count flags ack pending'.split(),values,strict=True)))
                if not snap.pending and predicate(snap): return snap
        time.sleep(.25)
    raise RuntimeError('condition timeout')
def act(case,action):
    out('case',case,'command',{'offline':'send','early':'send','alpha':'send','bravo':'send','charlie':'send'}.get(action,action))
    cmd(action+':'+case)
def create(case):
    observe(case,lambda s:s.supported and (role!='a' or s.online==2))
    barrier(case+'ready')
    if role=='a':act(case,'create')
    observe(case,lambda s:s.room if role=='a' else s.invite)
    barrier(case+'created')
def exact(s):
    return (s.mask,s.count)==((14,3) if role=='c' else (15,4))
def group():
    create('live')
    if role=='b':act('live','join')
    if role!='c':
        observe('live',lambda s:s.links==1)
        if role=='a':act('live','early')
        observe('live',lambda s:s.mask==1 and (role=='b' or s.ack==1))
    barrier('beforeC')
    out('PASS short path: three online, created, invited and first delivery acknowledged')
    if role=='c':
        mark('click').write_text(str(time.monotonic_ns()))
        act('live','join')
    observe('live',lambda s:s.links==2 and (role!='c' or s.count==0))
    elapsed=(time.monotonic_ns()-int(mark('click','c').read_text()))/1e9
    out('two links after join seconds',elapsed)
    barrier('alljoined')
    act('live',dict(a='alpha',b='bravo',c='charlie')[role])
    observe('live',lambda s:exact(s) and s.ack==dict(a=3,b=4,c=8)[role])
    confirmed=(time.monotonic_ns()-int(mark('click','c').read_text()))/1e9
    out('messages confirmed after join seconds',confirmed)
    barrier('confirmed')
    until=time.monotonic()+65
    while time.monotonic()<until:
        snap=observe('live',lambda s: True,10)
        require(snap.links==2 and exact(snap),'link lost across renewal')
        time.sleep(.55)
    barrier('renewed')
    require('link_closed' not in events,'original connected edge closed')
    out('PASS links across renewal')
    if sys.platform=='darwin':
        require(elapsed<=30 and confirmed<=30,'Mac three peers not connected within 30 seconds')
        if trial!='3': return
    if trial=='3' or sys.platform=='win32':
        create('negative')
        if role=='b':act('negative','reject')
        if role=='a':
            observe('negative',lambda s:s.flags&1)
            act('negative','revoke')
            observe('negative',lambda s:s.flags==3)
        else:observe('negative',lambda s:not s.invite and not s.room)
        barrier('negativeDone')
        create('expiry')
    if role=='c':
        proc.terminate()
        proc.wait(timeout=12)
        mark('offline').touch()
    else:
        barrier('offline','c')
        start=time.monotonic()
        observe('live',lambda s:s.links==1 and s.online==1,110)
        barrier('remaining','ab')
        if role=='b':act('live','offline')
        observe('live',lambda s:s.mask==31 and s.count==5 and (role=='a' or s.ack&16))
        require(events.count('link_closed')==1,'unexpected loss of surviving channel')
        out('PASS survivor message and receipt on original channel')
        if trial=='3' or sys.platform=='win32':
            time.sleep(max(0,125-(time.monotonic()-start)))
            observe('expiry',lambda s:(s.flags&4)>0 if role=='a' else not s.invite,60)
    barrier('expired')
def echo():
    until=None
    while until is None or time.monotonic()<until:
        check()
        cmd('echo')
        if until is None:
            wait('listener A')
            wait('state A Listening [0-9]+ [0-9]+')
            until=time.monotonic()+7200
            out('READY 7200')
        time.sleep(.5)
def exercise():
    wait('started')
    if mode=='group' and role!='a':
        previous='a' if role=='b' else 'b'
        deadline=time.monotonic()+300
        while not mark('signed',previous).exists():
            check()
            require(time.monotonic()<deadline,'login order')
            time.sleep(.25)
    with sync_playwright() as pw: authenticate(pw,None,account)
    wait('signed')
    mark('signed').touch()
    if wait('state (?:none|A|B|C) Off 0 0',events.index('signed')+1).split()[1]!='A':
        pos=cmd('A')
        wait('state A Off 0 0',pos)
    if mode=='echo':echo()
    elif phase=='group':group()
    else:
        observe('live',lambda s:s.supported)
        act('live','history')
        observe('live',lambda s:exact(s) if role=='c' else s.mask==31 and s.count==5)
        barrier('history')
        out('PASS local history')
if not cross:shutil.copy2(base/'candidate-bin',binary)
for phase in ((['group','restart'] if trial=='3' else ['group']) if mode=='group' else ['new']):
    events=[]
    proc=subprocess.Popen([binary],env=appenv,stdin=subprocess.PIPE,
        stdout=subprocess.DEVNULL,stderr=subprocess.PIPE,text=True,errors='replace')
    reader=threading.Thread(target=watch,args=(proc.stderr,),daemon=True)
    reader.start()
    try:
        exercise()
        out('PASS')
    except Exception as exc:
        (base/'abort').touch()
        out('FAIL',type(exc).__name__,[f.lineno for f in traceback.extract_tb(exc.__traceback__) if f.filename==__file__])
        sys.exit(1)
    finally:
        if proc.poll() is None:proc.terminate()
        try:proc.wait(timeout=8)
        except subprocess.TimeoutExpired:proc.kill();proc.wait()
        reader.join(5)
    if mode=='group':barrier('closed')
