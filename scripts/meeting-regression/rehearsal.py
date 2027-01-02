import json
import os
import subprocess
import sys
import time
from pathlib import Path
import numpy as np
from check import match, require
from meeting_audio import rate

def witness(pages, label, caps):
    ports=[]
    for p in pages.values():
        pairs=p.evaluate('activeAllocations()')
        require(len(pairs)==2 and all(len(v)==1 for v in pairs),'allocation ambiguous')
        ports.extend(v[0] for v in pairs)
    probe=Path(__file__).with_name('allocation.py')
    sizes={k:proc.samples for k,(proc,_) in caps.items()}
    result=json.loads(subprocess.check_output(['sudo',sys.executable,str(probe)],input=json.dumps(ports),text=True))
    print('TURN', label, result, flush=True)
    for i,key in enumerate('AB'):
        rows=result['bytes'][2*i:2*i+2]
        require(all(min(row)>0 for row in rows) and min(map(sum,zip(*rows)))>5000,'no two-way media')
        proc=caps[key][0]
        require(proc.samples-sizes[key] >= rate*5,'missing simultaneous recording')
        match(proc.read(-7*rate),key)

def spawn():
    p=subprocess.Popen([sys.executable,str(Path(__file__).with_name('bridge_probe.py'))])
    time.sleep(.5)
    require(p.poll() is None,'bridge not ready')
    import urllib.request
    try:
        with urllib.request.urlopen("http://127.0.0.1:18780/",timeout=4) as r:
            require(r.status==200,'proxy unavailable')
    except Exception:
        p.terminate()
        p.wait(timeout=5)
        raise
    print("signal proxy ready",time.time(),flush=True)
    return p

def gap(proc,offset=0):
    data=proc.read(offset)
    bins=[]
    for start in range(0,len(data),rate*10):
        a=data[start:start+rate*10]
        x=a[:len(a)//480*480].reshape(-1,480).astype(float)
        bins.extend(((x*x).mean(axis=1)>100**2).tolist())
    hits=np.flatnonzero([True,*bins,True])
    return round((max(np.diff(hits))-1)/100,3)

def transition(pages,panels,button,wait,capture,finish,control):
    global bridge
    caps={k:capture(k,'release') for k in 'AB'}
    try:
        wait(9000)
        witness(pages,'ready',caps)
        control('ready')
        for k in pages:
            offsets[k]=streams[k][0].samples
        print('isolated-ready',time.time(),flush=True)
        bridge.terminate()
        bridge.wait(timeout=5)
        wait(2500)
        bridge=spawn()
        wait(31000)
        control('after')
        witness(pages,'after',caps)
        for k,p in pages.items():
            routes=p.evaluate('pathState()')['routes']
            require(len(routes)==2 and all(r['policy']=='relay' and r.get('relayProtocol')=='udp'
                and r['candidate'] in ('prflx','relay') for r in routes),'unexpected switch route')
            print('continuous',k,streams[k][0].samples,flush=True)
        for panel in panels:
            require(button(panel,'关闭麦克风').is_visible(),'unexpected mute')
    finally:
        finish(caps)
    for key,(proc,_) in caps.items():
        value=gap(proc)
        print('release-gap',key,value,flush=True)
        require(value<=2,'release interruption')

controls={}
def start_control(pw,root,capture):
    global bridge
    bridge=spawn()
    for side,source,role in [('C','A','offerer'),('D','B','answerer')]:
        b=pw.chromium.launch(executable_path='/usr/bin/google-chrome',headless=False,
          env={**os.environ,'PULSE_SINK':'speaker'+side},
          args=['--autoplay-policy=no-user-gesture-required','--use-fake-device-for-media-stream',
                '--use-file-for-fake-audio-capture='+str(root/(source+'.wav')),
                '--disable-background-timer-throttling','--disable-renderer-backgrounding'])
        p=b.new_page()
        controls[side]=(b,p)
        p.context.grant_permissions(['microphone'],origin='http://127.0.0.1:18796')
        p.goto('http://127.0.0.1:18796/e2e/private-meeting-harness.html')
        p.evaluate("""async role=>{
          const {BrowserMeetingEdge}=await import('/src/lib/meeting/edge.ts');
          const stream=await navigator.mediaDevices.getUserMedia({audio:true});
          window.track=stream.getAudioTracks()[0];
          window.edge=new BrowserMeetingEdge({role,route:'direct',iceServers:[],
            localTrack:s=>s==='microphone'?track:null,
            events:{onState:()=>{},onChat:()=>{},onChatOpen:()=>{},onTrack:(s,t)=>{
              if(s!=='microphone')return;
              window.remote=new Audio();remote.srcObject=new MediaStream([t]);remote.play();
            }}});
        }""",role)
    a,b=(v[1] for v in controls.values())
    offer=a.evaluate('edge.createOffer()')
    answer=b.evaluate('s=>edge.acceptOffer(s)',offer)
    a.evaluate('s=>edge.acceptAnswer(s)',answer)
    for _,p in controls.values():
        p.wait_for_function('edge.state==="connected" && window.remote?.currentTime>0')
    global streams
    streams={k:capture(k,'mesh') for k in controls}

def control(stage):
    for k,(_,p) in controls.items():
        require(p.evaluate('edge.state==="connected" && track.readyState==="live"'),'control dropped')
        proc,path=streams[k]
        require(proc.poll() is None,'recording stopped')
        match(proc.read(-7*rate),'A' if k=='C' else 'B')
        if stage=='ready':
            offsets[k]=proc.samples
        if stage=='after':
            value=gap(proc,offsets[k])
            print('control-gap',k,value,flush=True)
            require(value<=2,'mesh gap')
    print('control',stage,time.time(),flush=True)

offsets={}
streams={}
bridge=None
def cleanup():
    if bridge is not None:
        bridge.terminate()
        bridge.wait(timeout=5)
    for proc,_ in streams.values():
        proc.terminate()
        proc.wait(timeout=5)
    for b,_ in controls.values():
        b.close()
