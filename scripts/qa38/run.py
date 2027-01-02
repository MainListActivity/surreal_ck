"""Run only on two isolated virtual desktops with synthetic identities."""
import os, re, time, json, subprocess, sys, threading, shutil, traceback, hashlib
from pathlib import Path
from urllib.parse import urlsplit
from playwright.sync_api import sync_playwright
role=sys.argv[1]
assert role in ('a','c') and os.environ.get('RUNNER_ENVIRONMENT')=='github-hosted'
peer='c' if role=='a' else 'a'
base=Path(os.environ['RUNNER_TEMP'])
fixture=json.loads((base/'fixtures'/role).read_text())
assert fixture['email']==f'qa-jiji-016-intel38-{role}@qa.maplayer.top'
account=dict(email=fixture['email'],password=fixture['pass'])
mac=sys.platform=='darwin'
home=base/('desktop-'+role) if mac else Path.home()
if mac:
    from mac import capture
    home.mkdir(mode=0o700)
    os.mkfifo(home/'launch.fifo',0o600)
    os.environ['JIJI_TEST_PROFILE']=str(home/'browser')
    chat=home/'Library/Application Support/top.maplayer.collaboration/chat'
    bundle=home/'吉吉.app'
    binary=bundle/'Contents/MacOS/surreal-collaboration'
else:
    chat=Path(os.environ['XDG_DATA_HOME'])/'top.maplayer.collaboration/chat'
    binary=home/'Jiji'
def grab(kind):
    if mac and role=='c':
        try: capture(proc.pid,phase,kind)
        except Exception as error: out('capture unavailable',type(error).__name__)
def require(ok,msg):
    if not ok: raise RuntimeError(msg)
def out(*args):
    print(round(time.monotonic(),3),phase,role,*args,flush=True)
def mark(tag,who=role):
    return base/f'{phase}-{tag}-{who}'
def sync(tag):
    mark(tag).touch()
    until=time.monotonic()+300
    while not mark(tag,peer).exists():
        if mark('abort',peer).exists() or time.monotonic()>until: raise RuntimeError('peer')
        time.sleep(.2)
def watch(stream):
    for line in stream:
        if re.fullmatch(r'QA38 (?:started|signed|pair|listener [AC]|inbox [0-9]+|transport_ready|os_status -?[0-9]+|key_timeout|key_begin|key_end (?:true|false)|restore_ok|restore_failed|hit|miss|search_failed|state (?:none|other|A|C) (?:Off|Starting|Listening|Negotiating|Connected|Stopping|CloseFailed) [0-9]+ [0-9]+)\n',line):
            item=line[5:].strip()
            if not events or events[-1]!=item: out(item)
            events.append(item)
def wait(pattern,start=0,timeout=110):
    until=time.monotonic()+timeout
    next_check=0
    while time.monotonic()<until:
        if mac and stage in ('connect','history') and 'key_begin' in events and time.monotonic()>next_check:
            next_check=time.monotonic()+0.75
            grab('authorization')
            if role=='c' and phase!='seed':
                prompts=list(Path('evidence').glob(phase+'-authorization-*.png'))
                if prompts:
                    if phase=='again': raise RuntimeError('repeat prompt')
                    if len(prompts)>len(handled):
                        time.sleep(1)
                        grab('pending')
                        from authorize import respond
                        require(respond('Allow' if phase=='restart' else 'Always Allow'),'system UI')
                        handled.update(prompts)
                        time.sleep(1)
        for item in events[start:]:
            if re.fullmatch(pattern,item): return item
        if proc.poll() is not None or mark('abort',peer).exists(): break
        time.sleep(.15)
    out('not observed',pattern)
    raise RuntimeError('state')
def cmd(action):
    pos=len(events)
    out('action',action)
    proc.stdin.write(action+'\n')
    proc.stdin.flush()
    return pos

def authenticate(pw, profile, account):
    global stage
    stage = "browser-start"
    if os.name == "posix":
        import select
        from urllib.parse import parse_qs
        require(phase in ("new","restart","old","old_restart","reboot","group","seed","always","again","direct","switch"),"isolated browser phase")
        (home/"current-browser-profile").write_text(phase)
        browser_profile=Path(os.environ["JIJI_TEST_PROFILE"]+"-"+phase)
        require(not browser_profile.exists(),"fresh phase browser profile required")
        stage = "open-system-browser"
        fd = os.open(home / "launch.fifo", os.O_RDWR | os.O_NONBLOCK)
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
            str(browser_profile), channel="chrome",headless=False,locale="zh-CN",args=["--no-first-run"])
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

def snapshot():
    rows=sorted(chat.rglob('*.json'))
    sealed=[p for p in rows if p.read_bytes().startswith(b'JJH2')]
    out('sealed',len(sealed),'vault',(chat/'.vault').is_file())
    return {p:hashlib.sha256(p.read_bytes()).digest() for p in sealed}
def exercise():
    global stage
    wait('started')
    if role=='c': sync('login')
    with sync_playwright() as pw: authenticate(pw,None,account)
    wait('signed')
    scope=wait('state (?:none|A|C) Off 0 0',events.index('signed')+1).split()[1]
    out('initial scope',scope)
    if role=='a': sync('login')
    stage='select'
    for target in (['C','A'] if role=='c' and phase=='switch' else ['A']):
        if scope!=target:
            pos=cmd(target)
            wait('signed',pos)
            wait(f'state {target} Off 0 0',pos)
            scope=target
    stage='listen'
    pos=cmd('listen')
    wait('listener A',pos)
    wait('state A Listening 0 0',pos)
    wait('inbox 0',pos)
    sync('ready')
    stage='invite'
    if role=='a': cmd('invite')
    else:
        wait('state A Listening 1 0',pos)
        cmd('accept')
    stage='connect'
    wait('state A Connected [0-9]+ [0-9]+',pos,150)
    sync('connected')
    stage='history'
    if phase not in ('restart','always','again'): cmd('send-'+role)
    wait('pair',pos)
    sync('pair')
    grab('pair')
    if role=='c':
        for action,expect in [('search','hit'),('miss','miss'),('search','hit')]:
            wait(expect,cmd(action))
    if role=='c' and phase in ('restart','always'): require(handled,'missing dialog')
    sync('searched')
    stage='audit'
    saved=snapshot()
    require(len(saved)==2 and (chat/'.vault').is_file(),'archive')
    if phase in ('restart','always','again'): require(saved==seed,'unchanged')
    return saved
failed=False
seed=None
for phase in ('seed','restart','always','again'):
    handled=set()
    stage='setup'
    proc=None
    events=[]
    try:
        if phase in ('restart','always','again'):
            require(seed and snapshot()==seed,'seed')
        elif chat.exists(): chat.rename(chat.with_name('before-'+phase))
        src='control' if role=='c' and phase in ('seed','reboot') else 'candidate'
        out('install',src)
        appenv=dict(os.environ,JIJI_QA38='isolated')
        if mac:
            appenv.update(JIJI_QA_DATA_HOME=str(home),JIJI_QA_PIPE=str(home/'launch.fifo'))
            if phase in ('seed','restart'):
                if bundle.exists(): bundle.rename(home/('previous-'+phase+'.app'))
                subprocess.run(['ditto',base/(src+'.app'),bundle],check=True)
            subprocess.run(['codesign','--verify','--strict',bundle],check=True)
        else: shutil.copy2(base/src,binary)
        proc=subprocess.Popen([binary],env=appenv,
            stdin=subprocess.PIPE,stdout=subprocess.DEVNULL,stderr=subprocess.PIPE,
            text=True,errors='replace')
        reader=threading.Thread(target=watch,args=(proc.stderr,),daemon=True)
        reader.start()
        result=exercise()
        sync('verified')
        if phase=='seed': seed=result
        out('authorized dialogs',len(handled))
        out('PASS')
    except Exception as exc:
        failed=True
        if proc and stage in ('listen','invite','connect','history','audit'):
            grab('authorization')
            grab('stopped')
            if seed: out('sealed unchanged',snapshot()==seed)
        out('FAIL',stage,type(exc).__name__,[f.lineno for f in traceback.extract_tb(exc.__traceback__) if f.filename==__file__])
        mark('abort').touch()
    finally:
        if proc is not None:
            proc.terminate()
            try: proc.wait(timeout=8)
            except subprocess.TimeoutExpired: proc.kill();proc.wait()
            reader.join(5)
        mark('closed').touch()
        for _ in range(900):
            if mark('closed',peer).exists(): break
            time.sleep(.2)
        else: sys.exit(1)
    if failed or mark('abort',peer).exists(): sys.exit(1)
sys.exit(int(failed))
