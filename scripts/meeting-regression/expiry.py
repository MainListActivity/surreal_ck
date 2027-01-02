import numpy as np
import time, os, subprocess, re
from pathlib import Path
from meeting_audio import rate
from check import match, recording

# Only TTLs and route types leave the isolated page.
INSTALL = """(relay) => {
 const Native=window.RTCPeerConnection, sockets=new Set(), pcs=new Set();
 const cfg=c=>relay?{...c,iceTransportPolicy:'relay'}:c;
 const ttl=c=>Math.max(-9999,...(c?.iceServers||[]).map(s=>Number(s.username?.split(':')[0])||0).map(n=>Math.floor(n-Date.now()/1000)));
 const first=[], swaps=[];
 window.RTCPeerConnection=class extends Native {
   constructor(c,...args){super(cfg(c),...args);pcs.add(this);first.push(ttl(c))}
   setConfiguration(c){swaps.push(ttl(c));return super.setConfiguration(cfg(c))}
 };
 window.WebSocket=new Proxy(window.WebSocket,{construct(base,args){
   const socket=Reflect.construct(base,args);
   if(new URL(socket.url).pathname.endsWith('/rtc')) sockets.add(socket);
   return socket;
 }});
 window.cutSignal=()=>{let n=0;for(const s of sockets)if(s.readyState===1){s.close(4001);n++}return n};
 window.pathState=async()=>{
   const routes=[];
   for(const pc of pcs){
     if(pc.connectionState==='closed')continue;
     const stats=await pc.getStats();
     for(const s of stats.values())if(s.type==='transport'&&s.selectedCandidatePairId){
       const pair=stats.get(s.selectedCandidatePairId);
       const local=stats.get(pair?.localCandidateId);
       routes.push([local?.candidateType==='relay'?'relay':local?'direct':'unknown',ttl(pc.getConfiguration()),pc.connectionState==='connected'])
     }
   }
   return {routes,first,swaps}
 }
}"""

def inbound_ports(side):
    pids=set(Path('/sys/fs/cgroup/meeting-'+side+'/cgroup.procs').read_text().split())
    ports=set()
    for line in subprocess.check_output(['sudo','ss','-Huanp'],text=True).splitlines():
        if pids.intersection(re.findall(r'pid=(\d+)',line)):
            port=line.split()[3].rsplit(':',1)[1]
            if port.isdigit() and int(port)>1024:ports.add(port)
    assert ports
    return ports

def run(h, g, kind, api):
    pages,button,wait,capture,finish,rule,events=api
    button(h,'开启麦克风').click()
    button(h,'关闭麦克风').wait_for()
    g.locator('.media audio').first.wait_for(state='attached', timeout=40000)
    if button(g,'开启声音').is_visible(): button(g,'开启声音').click()
    def state(stage):
        good=True
        for k,p in pages.items():
            v=p.evaluate('pathState()')
            print(kind,stage,k,v,flush=True)
            good &= bool(v['routes']) and all(r[0]==kind and r[2] for r in v['routes'])
            if stage.startswith('pre') and k==side:good &= all(r[1]<0 for r in v['routes'])
            if stage.startswith('post') and k==side:
                good &= all(r[1]>0 for r in v['routes'])
        return good
    wait(6000)
    if not state("initial"):
        wait(6000)
        assert state("initial-recheck")
    deadline=time.monotonic()+(60 if os.getenv("LOCAL_FIXTURE") else 610)
    while time.monotonic()<deadline:wait(5000)
    failures=0
    for i,side in enumerate('BA',1):
        label=kind+str(i)
        pre={k:capture(k,label+'pre') for k in pages}
        wait(9500)
        finish(pre)
        good=state('pre'+str(i))
        for k in pages:
            try:match(recording(events,label+'pre'+k)[1][-7*rate:],k)
            except ValueError:good=False
        p=pages[side]
        caps={}
        ports=inbound_ports(side)
        installed=[]
        print(label,'receive sockets',len(ports),flush=True)
        try:
            for exe in ['iptables','ip6tables']:
                for port in ports:
                    args=['INPUT','-p','udp','--dport',port,'-j','DROP']
                    subprocess.run(['sudo',exe,'-w','3','-I',*args],check=True)
                    installed.append((exe,args))
            rule(True,side,[])
            p.context.set_offline(True)
            n=p.evaluate('cutSignal()')
            print(label,'cut',side,n,flush=True)
            good &= n>0
            wait(8700)
            caps={k:capture(k,label) for k in pages}
            wait(3300)
        finally:
            online=time.time()
            for exe,args in installed:subprocess.run(['sudo',exe,'-w','3','-D',*args],check=True)
            rule(False,side,[])
            p.context.set_offline(False)
        wait(23500)
        finish(caps)
        good &= state('post'+str(i))
        for k in pages:
            try:
                start,x=recording(events,label+k)
                frames=x[:len(x)//480*480].reshape(-1,480).astype(float)
                ids=np.where((frames*frames).mean(axis=1)>100**2)[0]
                if not len(ids):raise ValueError('silent')
                pos=int(ids[0])
                secs=round(start/1000-online+pos/100,3)
                print(label,k,'seconds',secs,flush=True)
                hit=match(x[pos*480:pos*480+7*rate],k)
                print(label,k,'match',hit,flush=True)
                good &= 0<=secs<=10
            except ValueError as e:
                print(label,k,'audio incomplete',str(e)[:60],flush=True)
                good=False
        good &= all(button(panel,'关闭麦克风').is_visible() for panel in [h,g])
        print(label,'pass',good,flush=True)
        failures+=int(not good)
        wait(8000)
    assert not failures
