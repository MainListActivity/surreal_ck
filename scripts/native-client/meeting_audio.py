"""Hosted synthetic two-party conference. No production media or meeting is reused."""
import hashlib,json,os,re,subprocess,sys,time,wave,traceback
from pathlib import Path
from urllib.parse import urlsplit
import numpy as np
from playwright.sync_api import sync_playwright
linux=sys.platform=="linux"
rate=48000
freqs={"a":[440,680,920,1160],"b":[560,800,1040,1280]}
def signal(role,nonce):
    rng=np.random.default_rng(int(nonce)*2+(role=="b"))
    code=rng.integers(0,4,31)
    t=np.arange(rate//5)/rate
    pulse=np.minimum(1,np.minimum(t,.2-t)*100)
    raw=np.concatenate([pulse*np.sin(2*np.pi*freqs[role][i]*t) for i in code])
    return code,(raw*14000).astype("<i2")
def save(p,data):
    with wave.open(str(p),'wb') as f:
        f.setparams((1,2,rate,0,'NONE',''))
        f.writeframes(data.tobytes())
def score(samples,role,nonce):
    x=samples[:len(samples)//2400*2400].reshape(-1,2400).astype(float)
    if len(x)<40: return {"short":len(x)}
    spec=abs(np.fft.rfft(x*np.hanning(2400),axis=1))/600
    out={"rms":round(float(np.sqrt((x*x).mean())),1)}
    for r in 'ab':
        s=spec[:,np.array(freqs[r])//20]
        code=np.repeat(signal(r,nonce)[0],4)
        ts=np.arange(len(s))
        peak=s.max(axis=1)
        hits=max(np.mean((s.argmax(axis=1)==code[(ts+i)%len(code)]) & (peak>50)) for i in range(len(code)))
        out[r]=[round(float(np.median(peak)),1),round(float(hits),3)]
    return out

def start_audio(role,nonce):
    code,raw=signal(role,nonce)
    if not linux:
        p=Path(os.environ['RUNNER_TEMP'])/'input.wav'
        save(p,raw)
        return ['--use-fake-device-for-media-stream','--use-file-for-fake-audio-capture='+str(p)],None
    voice=Path(os.environ["RUNNER_TEMP"])/"spoken.wav"
    phrase="Alpha station, one two three, northern river, signal from alpha. Four seven six." if role=="a" else "Bravo calling, eight nine five, southern ocean, signal from bravo. Two zero three."
    subprocess.run(["espeak-ng","-v","en-us" if role=="a" else "en-gb","-s","155","-w",str(voice),phrase],check=True)
    with wave.open(str(voice)) as f:
        speech=np.frombuffer(f.readframes(f.getnframes()),dtype="<i2").astype(float)
        speech=np.interp(np.arange(len(raw))*f.getframerate()/rate,np.arange(len(speech)),speech,right=0)
    envelope=.25+.65*np.minimum(1,np.convolve(abs(speech[::48]),np.ones(30)/30,mode="same").repeat(48)/1500)
    raw=np.clip(speech*.63+raw*.52*envelope,-31000,31000).astype("<i2")
    def pact(*a): subprocess.run(['pactl',*a],check=True,stdout=subprocess.DEVNULL)
    subprocess.run(['pulseaudio','--start','--exit-idle-time=-1'],check=True)
    for name in ('stimulus','speaker'):
        pact('load-module','module-null-sink','sink_name='+name,'rate=48000','channels=1')
    pact('load-module','module-remap-source','master=stimulus.monitor','source_name=synthetic','channels=1','channel_map=mono','master_channel_map=mono')
    pact('set-default-source','synthetic')
    pact('set-default-sink','speaker')
    os.environ.update(PULSE_SOURCE='synthetic',PULSE_SINK='speaker')
    player=subprocess.Popen(['pacat','--playback','--device=stimulus','--raw','--channels=1','--format=s16le','--rate=48000'],stdin=subprocess.PIPE)
    import threading
    def loop():
        try:
            while True: player.stdin.write(raw.tobytes())
        except BrokenPipeError: pass
    threading.Thread(target=loop,daemon=True).start()
    return [],player,raw

def run(args,url,state,account):
    role=args.role
    out=args.evidence
    flags,player,stimulus=start_audio(role,args.nonce)
    log=[]
    def event(kind,**details):
        row=dict(at=round(time.time(),2),event=kind,**details)
        print(json.dumps(row),flush=True)
        log.append(row)
        (out/'events.json').write_text(json.dumps(log,indent=2))
    with sync_playwright() as pw:
        opts=dict(channel="chrome",headless=False,args=flags+['--no-first-run','--autoplay-policy=no-user-gesture-required','--disable-background-timer-throttling'])
        if linux:
            wrapper=Path.home()/'meeting-chrome'
            wrapper.write_text('#!/bin/bash\nset -e\necho $$ | sudo tee /sys/fs/cgroup/jiji-audio/cgroup.procs >/dev/null\nexec /usr/bin/google-chrome "$@"\n')
            wrapper.chmod(0o700)
            opts.pop('channel')
            opts['executable_path']=str(wrapper)
        browser=pw.chromium.launch(**opts)
        ctx=browser.new_context(locale="zh-CN",storage_state=state,service_workers="allow",viewport={"width":1420,"height":950})
        ctx.grant_permissions(["microphone"],origin="https://l.maplayer.top")
        ctx.add_init_script(path=Path(__file__).with_name("speech-taps.js"))
        anchor=ctx.new_page()
        def leave_request(req):
            return req.url.split("?")[0]=="https://data.maplayer.top/rpc" and req.method=="POST" and "fn::meeting_leave" in (req.post_data_buffer or b"").decode("utf8","ignore")
        def completed(req):
            if not leave_request(req): return
            try:
                r=req.response()
                event("leave-complete",status=r.status,ok=r.json()["result"][0]["status"]=="OK",worker=bool(req.service_worker))
            except Exception:
                event("leave-transport-finished")
        ctx.on("request",lambda r:event("leave-start",worker=bool(r.service_worker)) if leave_request(r) else None)
        ctx.on("requestfinished",completed)
        ctx.on("requestfailed",lambda r:event("leave-failed") if leave_request(r) else None)
        page=ctx.new_page()
        def track(ws):
            event("ws-open")
            ws.on("close",lambda *_:event("ws-close"))
            def sent(data):
                if isinstance(data,str): data=data.encode()
                for action in ("snapshot","renew","join","leave","poll_offers","poll_answers","post_offer","post_answer"):
                    if ("fn::meeting_"+action+"(").encode() in data:
                        event("wire",op=action)
            ws.on("framesent",sent)
        page.on("websocket",track)
        page.set_default_timeout(20000)
        page.on("dialog",lambda d:d.accept() if d.type=="confirm" else d.dismiss())
        test=page.get_by_test_id
        def snap(label):
            if urlsplit(page.url).netloc=="l.maplayer.top" and test('meeting-screen').is_visible():
                page.screenshot(path=str(out/(label+'.png')),mask=[test('meeting-code-input'),page.locator(".meeting header h1"),test("meeting-code"),page.locator(".invites")])
        members=test('meeting-members').locator('li')
        def roster(label):
            names=members.evaluate_all("""els=>els.map(el=>{const c=el.cloneNode(true);c.querySelectorAll('small').forEach(x=>x.remove());return c.textContent.replace('（我）','').trim()})""")
            labels=[hashlib.sha256(v.encode()).hexdigest()[:12] for v in names]
            event(label,count=len(names),distinct=len(set(labels)),labels=labels,status=test("meeting-peer").evaluate_all("els=>els.map(el=>el.dataset.status)"))
            snap(label)
            return len(set(labels))
        def is_on(name):
            return 'on' in (test(name).get_attribute("class") or "").split()
        def mic(enable):
            if test("room-mic").is_visible():
                if is_on("room-mic")!=enable: test("room-mic").click()
                page.wait_for_timeout(900)
                event("microphone",requested=enable,actual=is_on("room-mic"))
        def net(block):
            for exe in ("iptables","ip6tables"):
                if not block:
                    lines=subprocess.run(["sudo",exe,"-nvxL","OUTPUT"],capture_output=True,text=True).stdout.splitlines()
                    event("blocked-packets",family=exe,packets=sum(int(row.split()[0]) for row in lines if "jiji-audio" in row))
                subprocess.run(["sudo",exe,"-I" if block else "-D","OUTPUT","-m","cgroup","--path","jiji-audio","!","-o","lo","-j","DROP"],check=block)
            event("offline" if block else "online")
        def record(label,source='speaker.monitor'):
            if linux:
                ref=None
                if source=='speaker.monitor' and label!='empty-speaker':
                    with (out/(label+'-input.pcm')).open('wb') as sink:
                        ref=subprocess.Popen(['parec','--latency-msec=50','--device=synthetic','--raw','--rate=48000','--format=s16le','--channels=1'],stdout=sink)
                proc=subprocess.Popen(['parec','--latency-msec=50','--device='+source,'--raw','--rate=48000','--format=s16le','--channels=1'],stdout=subprocess.PIPE)
                try:
                    from concurrent.futures import ThreadPoolExecutor
                    with ThreadPoolExecutor(1) as pool:
                        future=pool.submit(proc.stdout.read,48000*2*7)
                        while not future.done(): page.wait_for_timeout(30)
                        data=future.result()
                finally: proc.terminate();proc.wait(timeout=6)
                if ref:
                    ref.terminate();ref.wait(timeout=6)
                    reference=np.fromfile(out/(label+'-input.pcm'),dtype='<i2')
                    save(out/(label+'-input.wav'),reference)
                    event("ref-"+label,score=score(reference,role,args.nonce))
                raw=np.frombuffer(data,dtype='<i2')
            else:
                data=page.evaluate("""async () => {
                  const c=new AudioContext({sampleRate:48000}); await c.resume();
                  const bus=c.createGain(), tap=c.createScriptProcessor(4096,1,1), a=[];
                  let source=null,stream=null;
                  function update(){
                    const el=document.querySelector('[data-testid="meeting-peer"] audio');
                    const current=el?.srcObject||null;
                    if(stream===current) return;
                    source?.disconnect();
                    stream=current;
                    source=current?c.createMediaStreamSource(current):null;
                    source?.connect(bus);
                  }
                  update();
                  const poll=setInterval(update,100);
                  tap.onaudioprocess=e=>{a.push(...e.inputBuffer.getChannelData(0))};
                  bus.connect(tap);tap.connect(c.destination);
                  await new Promise(r=>setTimeout(r,7000));clearInterval(poll);
                  tap.disconnect();source?.disconnect();await c.close();
                  return a.map(v=>Math.round(v*32767))
                }""")
                raw=np.asarray(data,dtype='<i2')
            save(out/(label+'.wav'),raw)
            event(label,score=score(raw,role,args.nonce),audio=page.locator('[data-testid="meeting-peer"] audio').count())
        def until(seconds):
            page.wait_for_timeout(max(1,int(1000*(epoch+seconds-time.time()))))
        try:
            def response(r):
                if "meeting" in urlsplit(r.url).path and r.request.resource_type in ["fetch","xhr"]:
                    suffix=urlsplit(r.url).path.split("/")[-1]
                    event("http",status=r.status,op=suffix if suffix in ["state","join","heartbeat","offers","answers","signal","snapshot","invite","leave","end","ice","poll","presence","refresh"] else "-")
            page.on("response",response)
            event("open",platform=sys.platform,device="pulse-speaker-monitor" if linux else "chromium-virtual-input-and-remote-track")
            page.goto(url,wait_until="domcontentloaded",timeout=90000)
            def ensure_lobby():
                for _ in range(105):
                    if page.url==url and test("meeting-code-input").is_visible(): break
                    if urlsplit(page.url).netloc=="l.maplayer.top":
                        login=page.get_by_role("button",name="登录",exact=True)
                        if login.count()==1 and login.is_visible(): login.click()
                    if urlsplit(page.url).scheme=="https" and urlsplit(page.url).netloc=="auth.maplayer.top" and urlsplit(page.url).path=="/login/ck":
                        for sel,key in [('input[autocomplete="username"]','email'),('input[type=password]','password')]:
                            assert urlsplit(page.url).scheme=="https" and urlsplit(page.url).netloc=="auth.maplayer.top"
                            page.locator(sel+':visible').fill(account[key])
                        page.locator('button[type=submit]:visible').click()
                    page.wait_for_timeout(1000)
                assert page.url==url and test("meeting-code-input").is_visible()
            ensure_lobby()
            version=page.evaluate("async()=> (await (await fetch('/runtime-version.json',{cache:'no-store'})).json()).sha")
            assert re.fullmatch("[a-f0-9]{40}",version)
            entry,match=page.evaluate("""async()=>{
              const src=document.querySelector('script[type=module][src*="/assets/main-"]').src;
              const html=await (await fetch("/",{cache:"no-store"})).text();
              return [new URL(src).pathname,html.includes(new URL(src).pathname)];
            }""")
            assert re.fullmatch(r"/assets/main-[a-zA-Z0-9_-]+[.]js",entry)
            event("lobby",version=version,entry=entry,match=match,via="desktop" if role=="a" else "browser")
            assert match and version=="d53346ed4e5da5307c05f256eb21ad09e51fd81e"
            if linux:
                record("local-input","synthetic")
                record("empty-speaker")
            snap("lobby")
            if role=='a':
                test("meeting-create").click()
            else:
                invitations=page.locator(".invites li")
                invitations.first.wait_for(timeout=200000)
                assert invitations.count()==1
                invitations.first.locator("button").click()
            test("prejoin-enter").wait_for()
            if not is_on("prejoin-mic"): test("prejoin-mic").click()
            page.wait_for_timeout(1800)
            snap('prejoin')
            test("prejoin-enter").click()
            test("meeting-room").wait_for(timeout=55000)
            mic(True)
            code=test("meeting-code").inner_text().split()[-1]
            event("entered",room=hashlib.sha256(code.encode()).hexdigest()[:16])
            roster('joined')
            if role=='a':
                assert members.count()==1
                page.locator('aside.side > button').first.click()
                checkbox=page.locator('.invite-box input[type=checkbox]')
                checkbox.first.wait_for()
                page.wait_for_timeout(2500)
                labels=page.locator('.invite-box label')
                guest=labels.filter(has_text=re.compile(r"(合成.*[Bb]$|1230e-b@)",re.I))
                host=labels.filter(has_text=re.compile(r"(合成.*[Aa]$|1230e-a@)",re.I))
                event("candidates",count=labels.count(),host=host.count(),guest=guest.count())
                assert guest.count()==1
                guest.locator("input").check()
                page.locator('.invite-box button.primary').click()
                page.wait_for_timeout(2000)
                event("invited",closed=not checkbox.first.is_visible())
            members.nth(1).wait_for(timeout=220000)
            assert roster("both")==2
            assert members.count()==2
            epoch=int(os.environ["SAMPLE_TIME"])
            while time.time()<epoch:
                if not any(e["event"]=="waiting" for e in log): roster("waiting")
                if test("meeting-finished").is_visible(): raise RuntimeError("premature finish")
                page.wait_for_timeout(4000)
            assert time.time()-epoch<8
            event("synced",epoch=epoch)
            page.evaluate("""()=>{
              window.notices=[];
              let previous="";
              const observe=()=>{
                const msg=document.querySelector('[data-testid=meeting-reconnecting]');
                const list=document.querySelector('[data-testid=meeting-members]');
                const absent=document.querySelector('[data-testid=meeting-absent]')?.innerText??'';
                const state={absent:!!absent,left:absent.includes('已离开'),online:navigator.onLine, banner:msg?.innerText.includes('正在重新连接，对方暂时听不到你')??false, peer:absent.includes('正在重新连接')||!!list?.innerText.includes('正在重新连接'), count:list?.children.length??0};
                if(JSON.stringify(state)!==previous){previous=JSON.stringify(state);window.notices.push({time:Date.now(),...state})}
              };
              new MutationObserver(observe).observe(document.body,{childList:true,subtree:true,characterData:true,attributes:true});
              observe();
              setInterval(observe,100);
            }""")
            if role=="a":
                proc=args.desktop
                assert proc.poll() is None
                windows=subprocess.run(["xdotool","search","--onlyvisible","--pid",str(proc.pid)],capture_output=True,text=True).stdout.splitlines()
                if windows:
                    subprocess.run(["xdotool","windowactivate",windows[-1],"key","alt+F4"],timeout=5,check=False)
                    page.wait_for_timeout(2000)
                method="window" if proc.poll() is not None else "terminate"
                if proc.poll() is None: proc.terminate()
                event("desktop-exit",method=method,result=proc.wait(timeout=8))
                page.bring_to_front()
            until(9)
            roster("after-desktop")
            record("desktop-audio")
            for mode,sec in [('network',20)]:
                until(sec)
                roster('pre-'+mode)
                try:
                    if role=='a':
                        net(True)
                        if mode=='network':ctx.set_offline(True)
                    until(sec+14)
                    if test('meeting-reconnecting').is_visible():
                        test('meeting-reconnecting').screenshot(path=str(out/"proof-reconnecting.png"),timeout=3000)
                    until(sec+37)
                    with (out/(mode+".pcm")).open('wb') as stream:
                        monitor=subprocess.Popen(["parec","--device=speaker.monitor","--latency-msec=50","--raw","--channels=1","--rate=48000","--format=s16le"],stdout=stream)
                    event("monitor-"+mode)
                    until(sec+40)
                finally:
                    if role=='a':
                        net(False)
                        if mode=='network':ctx.set_offline(False)
                until(sec+104)
                monitor.terminate();monitor.wait()
                pcm=np.fromfile(out/(mode+".pcm"),dtype="<i2")
                save(out/(mode+".wav"),pcm)
                event(mode,score=score(pcm[-7*rate:],role,args.nonce),states=page.evaluate("()=>window.mediaStates"),notices=page.evaluate("()=>window.notices"))
                roster("post-"+mode)
                assert test("meeting-code").inner_text().split()[-1]==code and members.count()==2
            def same():
                assert page.url==url and test("meeting-code").inner_text().split()[-1]==code
            def enter_again(refresh):
                test("meeting-code-input").wait_for(timeout=40000)
                if refresh: page.wait_for_timeout(900)
                if refresh and test("meeting-restore-join").is_visible():
                    test("meeting-restore-join").click()
                else:
                    test("meeting-code-input").fill(code)
                    test("meeting-join").click()
                test("prejoin-enter").wait_for()
                if not is_on("prejoin-mic"): test("prejoin-mic").click()
                page.wait_for_timeout(1400)
                test("prejoin-enter").click()
                test("meeting-room").wait_for(timeout=30000)
                same()
                mic(True)
                roster("reloaded" if refresh else "rejoined")
            if role=="b":
                until(130)
                event("refresh")
                page.reload(wait_until="domcontentloaded")
                event("refresh-key",stored=page.evaluate("()=>!!sessionStorage.getItem('ck.meeting-refresh')"))
                enter_again(True)
            until(180)
            same()
            roster("after-refresh")
            record("refresh-audio")
            if role=="b":
                until(195)
                event("click-leave")
                test("room-leave").click(no_wait_after=True)
                page.close()
                event("click-closed")
                anchor.wait_for_timeout(max(1,int(1000*(epoch+255-time.time()))))
                page=ctx.new_page()
                page.on("websocket",track)
                page.set_default_timeout(25000)
                test=page.get_by_test_id
                members=test("meeting-members").locator("li")
                page.goto(url,wait_until="domcontentloaded")
                ensure_lobby()
                enter_again(False)
                until(308)
                roster("before-tab-close")
                event("tab-close",worker=page.evaluate("async()=> (await navigator.serviceWorker.getRegistrations()).some(r=>r.active?.state==='activated')"))
                page.close()
                event("tab-closed")
                anchor.wait_for_timeout(16000)
            else:
                for at in [210,245,295,320,370,390]:
                    until(at)
                    roster("observer-"+str(at))
                    event("departure",notices=page.evaluate("()=>window.notices"),count=members.count())
                test("room-end").click()
                test("meeting-finished").wait_for(timeout=60000)
            event("capture-complete")
        except Exception as exc:
            if page.is_closed():
                event("failure",error=type(exc).__name__,line=traceback.extract_tb(exc.__traceback__)[0].lineno)
                raise
            if test('meeting-finished').is_visible():
                event("finished",reason=re.sub("[^一-龥 ]","",test('meeting-finished').locator('h2').inner_text())[:40])
            event("page-state",site=urlsplit(page.url).hostname in ("l.maplayer.top","auth.maplayer.top"),visible=[k for k in ["meeting-screen","meeting-code-input","meeting-finished","meeting-room","meeting-create","prejoin-enter","room-mic","meeting-chat-input"] if test(k).is_visible()])
            event("failure",error=type(exc).__name__,line=traceback.extract_tb(exc.__traceback__)[0].lineno)
            snap('failure')
            raise
        finally:
            if not page.is_closed() and role=='a' and test('room-end').is_visible(): test('room-end').click();page.wait_for_timeout(1800)
            elif not page.is_closed() and test('room-leave').is_visible(): test('room-leave').click()
            browser.close()
            if player: player.terminate()

def browser_link(expected):
    """Only the browser foregrounded by the client on a disposable desktop."""
    if sys.platform=="win32":
        import psutil
        from pywinauto import Desktop
        desktop=Desktop(backend="uia")
        def links():
            for window in desktop.windows(visible_only=True):
                if window.class_name()!="Chrome_WidgetWin_1": continue
                if psutil.Process(window.process_id()).name().lower() not in ("chrome.exe","msedge.exe"): continue
                for doc in window.descendants(control_type="Document"):
                    try: yield doc.iface_value.CurrentValue
                    except Exception: continue
    else:
        import ApplicationServices as ax
        from AppKit import NSWorkspace
        def get(obj,key):
            status,value=ax.AXUIElementCopyAttributeValue(obj,key,None)
            return value if not status else None
        def walk(n,depth=0):
            if get(n,"AXRole")=="AXWebArea":
                yield str(get(n,"AXURL"))
                return
            if depth<24:
                for child in get(n,"AXChildren") or []: yield from walk(child,depth+1)
        def links():
            app=NSWorkspace.sharedWorkspace().frontmostApplication()
            if app.bundleIdentifier() not in ("com.apple.Safari","com.google.Chrome","com.microsoft.edgemac"): return
            window=get(ax.AXUIElementCreateApplication(app.processIdentifier()),"AXFocusedWindow")
            if window: yield from walk(window)
    for _ in range(35):
        time.sleep(1)
        for value in links():
            if value==expected: return value
    raise RuntimeError("system URL was not observed")

if __name__=="__main__":
    from types import SimpleNamespace
    assert linux and os.environ.get("JIJI_ISOLATED_RUNNER")=="1"
    account=json.loads(Path(os.environ.pop("JIJI_FIXTURE_FILE")).read_text())
    assert account["email"]=="qa-jiji-real-1230e-b@qa.maplayer.top"
    out=Path("evidence/b")
    out.mkdir(parents=True)
    args=SimpleNamespace(role="b",nonce=os.environ["ROUND"],evidence=out)
    try:
        run(args,"https://l.maplayer.top/w/jiji-real-1230e-a/meeting",None,dict(email=account["email"],password=account["pass"]))
    except Exception as e:
        print("Browser stopped",type(e).__name__,flush=True)
        sys.exit(1)
    finally:
        (out/"result.json").write_text(json.dumps(dict(role="b",platform="browser",nonce=args.nonce)))
