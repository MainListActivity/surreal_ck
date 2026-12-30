import base64,os,subprocess
from pathlib import Path
from meeting_audio import np,score,start_audio,sync_playwright,save,signal
nonce="36249559"
_,player=start_audio('a',nonce)
path=Path(os.environ["RUNNER_TEMP"])/"second.wav"
save(path,signal("b",nonce)[1])
with sync_playwright() as pw:
    chrome=pw.chromium.launch(channel="chrome",headless=False,args=["--autoplay-policy=no-user-gesture-required"])
    ctx=chrome.new_context(permissions=["microphone"])
    page=ctx.new_page()
    page.route("**/*",lambda r:r.fulfill(body="<html><audio id='remote' loop></audio></html>",content_type="text/html"))
    page.goto("https://localhost/")
    page.evaluate("""async data=>{const el=document.querySelector('audio');el.src='data:audio/wav;base64,'+data; await el.play()}""",base64.b64encode(path.read_bytes()).decode())
    for ns,ec,ag in [(True,True,True),(True,False,True),(False,True,True),(False,False,False)]:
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
          a.onicecandidate=e=>{if(e.candidate)b.addIceCandidate(e.candidate)};
          b.onicecandidate=e=>{if(e.candidate)a.addIceCandidate(e.candidate)};
          b.ontrack=e=>tap(e.streams[0],1);
          a.addTrack(stream.getAudioTracks()[0],stream);
          await a.setLocalDescription(await a.createOffer());await b.setRemoteDescription(a.localDescription);
          await b.setLocalDescription(await b.createAnswer());await a.setRemoteDescription(b.localDescription);
        }""",[ns,ec,ag])
        for n in range(4):
            page.wait_for_timeout(7000)
            for k in [0,1]:
                raw=np.asarray(page.evaluate("k=>traces[k].splice(0).map(x=>Math.round(x*32767))",k),dtype='<i2')
                print("FILTERS",ns,ec,ag,n,k,score(raw,"a",nonce),flush=True)
        page.evaluate("async()=>{stream.getTracks().forEach(t=>t.stop());a.close();b.close();await ac.close()}")
    chrome.close()
player.terminate()
