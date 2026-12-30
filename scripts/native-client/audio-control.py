import base64,os,subprocess
from pathlib import Path
from meeting_audio import np,score,start_audio,sync_playwright,save,signal,rate
nonce="35473566"
_,player,_=start_audio('a',nonce)
path=Path(os.environ["RUNNER_TEMP"])/"second.wav"
import wave
role="b"
_,raw=signal(role,nonce)
voice=Path(os.environ["RUNNER_TEMP"])/"spoken.wav"
phrase="Alpha station, one two three, northern river, signal from alpha. Four seven six." if role=="a" else "Bravo calling, eight nine five, southern ocean, signal from bravo. Two zero three."
subprocess.run(["espeak-ng","-v","en-us" if role=="a" else "en-gb","-s","155","-w",str(voice),phrase],check=True)
with wave.open(str(voice)) as f:
    speech=np.frombuffer(f.readframes(f.getnframes()),dtype="<i2").astype(float)
    speech=np.interp(np.arange(len(raw))*f.getframerate()/rate,np.arange(len(speech)),speech,right=0)
envelope=.25+.65*np.minimum(1,np.convolve(abs(speech[::48]),np.ones(30)/30,mode="same").repeat(48)/1500)
raw=np.clip(speech*.63+raw*.52*envelope,-31000,31000).astype("<i2")

save(path,raw)
with sync_playwright() as pw:
    chrome=pw.chromium.launch(channel="chrome",headless=False,args=["--autoplay-policy=no-user-gesture-required"])
    ctx=chrome.new_context(permissions=["microphone"])
    page=ctx.new_page()
    page.route("**/*",lambda r:r.fulfill(body="<html><audio id='remote' loop></audio></html>",content_type="text/html"))
    page.goto("https://localhost/")
    page.evaluate("""async data=>{const el=document.querySelector('audio');el.src='data:audio/wav;base64,'+data; await el.play()}""",base64.b64encode(path.read_bytes()).decode())
    for ns,ec,ag in [(True,True,True),(True,False,True)]*2:
        page.evaluate("""async args=>{
          const [noiseSuppression,echoCancellation,autoGainControl]=args;
          window.stream=await navigator.mediaDevices.getUserMedia({audio:{noiseSuppression,echoCancellation,autoGainControl}});
          window.ac=new AudioContext({sampleRate:48000}); await ac.resume();
          window.traces=[[],[]];
          window.taps=[];
          function tap(st,k){
            const source=ac.createMediaStreamSource(st), node=ac.createScriptProcessor(4096,1,1);
            node.onaudioprocess=e=>traces[k].push(...e.inputBuffer.getChannelData(0)); source.connect(node);node.connect(ac.destination);taps.push(source,node);
          }
          tap(stream,0);
          window.a=new RTCPeerConnection();window.b=new RTCPeerConnection();
          b.ontrack=e=>{window.listen=new Audio();listen.srcObject=e.streams[0];listen.volume=0;listen.play();tap(e.streams[0],1)};
          async function gather(pc){
            if(pc.iceGatheringState!=='complete') await new Promise(resolve=>{pc.onicegatheringstatechange=()=>{if(pc.iceGatheringState==='complete')resolve()};setTimeout(resolve,3000)});
          }
          a.addTrack(stream.getAudioTracks()[0],stream);
          await a.setLocalDescription(await a.createOffer());await gather(a); await b.setRemoteDescription(a.localDescription);
          await b.setLocalDescription(await b.createAnswer());await gather(b);await a.setRemoteDescription(b.localDescription);
        }""",[ns,ec,ag])
        for n in range(10):
            if n==2: page.evaluate("()=>document.querySelector('audio').pause()")
            if n==4: page.evaluate("()=>document.querySelector('audio').play()")
            page.wait_for_timeout(7000)
            for k in [0,1]:
                raw=np.asarray(page.evaluate("k=>traces[k].splice(0).map(x=>Math.round(x*32767))",k),dtype='<i2')
                print("FILTERS",ns,ec,ag,n,k,score(raw,"a",nonce),flush=True)
        page.evaluate("async()=>{stream.getTracks().forEach(t=>t.stop());a.close();b.close();await ac.close()}")
    chrome.close()
player.terminate()
