"""Require expired TURN, actual transport failure, new ICE and two-way decoded audio."""
import os
import re
import subprocess
import time
from pathlib import Path

import numpy as np

from check import match, one, require
from meeting_audio import rate

# Credentials, candidates and descriptions never leave the page. Only local ordinals are reported.
INSTALL = """relay => {
 const Native=window.RTCPeerConnection, sockets=new Set(), pcs=[], generations=new Map(), changes=[];
 const timeline=[];
 const log=(name,id=0)=>timeline.push([Date.now(),name,id]);
 for(const name of ['online','offline'])window.addEventListener(name,()=>log(name));
 const cfg=c=>{
   if(!relay)return c;
   const iceServers=(c?.iceServers||[]).map(s=>({...s,urls:[].concat(s.urls).filter(u=>
     /^turn:.*:3478([?]transport=udp)?$/i.test(u))})).filter(s=>s.urls.length);
   return {...c,iceServers,iceTransportPolicy:'relay'};
 };
 const ttl=c=>Math.max(-9999,...(c?.iceServers||[]).map(s=>Number(s.username?.split(':')[0])||0).map(n=>Math.floor(n-Date.now()/1000)));
 window.RTCPeerConnection=class extends Native {
   constructor(c,...args){
     super(cfg(c),...args);
     const id=pcs.push(this);
     this.relayPorts=new Set();
     this.addEventListener('icecandidate',e=>{
       if(e.candidate?.type==='relay')this.relayPorts.add(e.candidate.port);
     });
     log('new',id);
     this.addEventListener('icecandidateerror',e=>log('ice-error-'+e.errorCode,id));
     this.addEventListener('icecandidate',e=>{if(e.candidate)log('gathered-'+e.candidate.type,id)});
     this.addEventListener('iceconnectionstatechange',()=>log(this.iceConnectionState,id));
     this.addEventListener('iceconnectionstatechange',()=>changes.push([id,this.iceConnectionState]));
   }
   close(){log('closed',pcs.indexOf(this)+1);super.close()}
   setConfiguration(c){return super.setConfiguration(cfg(c))}
 };
 window.WebSocket=new Proxy(window.WebSocket,{construct(base,args){
   const socket=Reflect.construct(base,args);
   if(new URL(socket.url).pathname.endsWith('/rtc')){
     sockets.add(socket);
     log('signal-attempt');
     socket.addEventListener('open',()=>log('signal-open'));
     socket.addEventListener('close',()=>log('signal-close'));
   }
   return socket;
 }});
 window.beginCut=()=>{timeline.length=0;window.oldSignals=[...sockets].filter(s=>s.readyState===1);return oldSignals.length};
 window.cutSignal=()=>{let n=0;for(const s of sockets)if(s.readyState===1){s.close(4001);n++}return n};
 window.activeAllocations=async()=>{
   const groups=[];
   for(const pc of pcs){
     if(pc.connectionState==='closed')continue;
     const stats=await pc.getStats();
     for(const s of stats.values())if(s.type==='transport'&&s.selectedCandidatePairId){
       const local=stats.get(stats.get(s.selectedCandidatePairId)?.localCandidateId);
       const ports=[...pc.relayPorts];
       if(local?.candidateType==='relay' && local.port && !ports.includes(local.port))ports.push(local.port);
       groups.push(ports.includes(local?.port)?[local.port]:ports);
     }
   }
   return groups;
 };
 window.pathState=async()=>{
   const routes=[];
   for(const [i,pc] of pcs.entries()){
     if(pc.connectionState==='closed')continue;
     const stats=await pc.getStats();
     const fragment=pc.localDescription?.sdp.match(/a=ice-ufrag:([^\\s]+)/)?.[1];
     if(fragment&&!generations.has(fragment))generations.set(fragment,generations.size+1);
     for(const s of stats.values())if(s.type==='transport'&&s.selectedCandidatePairId){
       const pair=stats.get(s.selectedCandidatePairId);
       const local=stats.get(pair?.localCandidateId);
       routes.push({id:i+1,gen:generations.get(fragment)||0,candidate:local?.candidateType,
         relayProtocol:local?.relayProtocol,policy:pc.getConfiguration().iceTransportPolicy,ttl:ttl(pc.getConfiguration()),state:pc.iceConnectionState});
     }
   }
   const old=window.oldSignals||[];
   return {routes,timeline:[...timeline],changes:[...changes],
     signalRetiring:old.length>0&&old.every(s=>s.readyState===WebSocket.CLOSING||s.readyState===WebSocket.CLOSED),
     signalGone:old.length>0&&old.every(s=>s.readyState===WebSocket.CLOSED),
     newSignal:[...sockets].some(s=>!old.includes(s)&&s.readyState===WebSocket.OPEN),
     closed:pcs.flatMap((pc,i)=>pc.connectionState==="closed"?[i+1]:[])};
 }
}"""


def inbound_ports(side):
    pids = set(Path('/sys/fs/cgroup/meeting-' + side + '/cgroup.procs').read_text().split())
    ports = set()
    for line in subprocess.check_output(['sudo', 'ss', '-Huanp'], text=True).splitlines():
        if pids.intersection(re.findall(r'pid=(\d+)', line)):
            port = line.split()[3].rsplit(':', 1)[1]
            if port.isdigit() and int(port) > 1024:
                ports.add(port)
    require(bool(ports), "no receiver sockets")
    return ports


def measure(data, cut, online, receiver):
    # Offsets are in seconds from the first sample.
    match(data[rate:8*rate], receiver)
    frames = data[:len(data)//480*480].reshape(-1,480).astype(float)
    audible = np.flatnonzero((frames*frames).mean(axis=1) > 100**2)
    middle = int((cut + online)*50)
    before, after = audible[audible < middle], audible[audible >= middle]
    require(bool(len(before) and len(after)), "missing audio")
    stop, start = (int(before[-1])+1)/100, int(after[0])/100
    pos = int(after[0])*480
    hit = match(data[pos:pos+7*rate], receiver)
    print(receiver, "cut/stop/unblock/start/gap/recovery/match",
          *[round(v,3) for v in (cut,stop,online,start,start-stop,start-online,hit)], flush=True)
    require(cut-0.3 <= stop <= cut+5 and 0 <= start-online <= 10, "outage or recovery outside limits")


def run(h, g, kind, api):
    pages, button, wait, capture, finish, rule, events = api
    button(h,'开启麦克风').click()
    button(h,'关闭麦克风').wait_for()
    g.locator('.media audio').first.wait_for(state='attached', timeout=40000)
    if button(g,'开启声音').is_visible():
        button(g,'开启声音').click()

    def state(stage):
        rows = {key:p.evaluate('pathState()') for key,p in pages.items()}
        print(kind, stage, rows, flush=True)
        return rows

    def correct(rows):
        allowed = {'relay','prflx'} if kind=='relay' else {'host','srflx','prflx'}
        return all(len(v['routes'])>=2 and all(r.get('candidate') in allowed and r['gen'] and
                   (kind!='relay' or (r.get('relayProtocol')=='udp' and r['policy']=='relay')) and
                   r['state'] in ('connected','completed') for r in v['routes']) for v in rows.values())

    import rehearsal
    rehearsal.streams.update({key:capture(key,'continuous') for key in pages})
    wait(9500)
    require(correct(state("initial")), "wrong path")
    rehearsal.witness(pages,'initial',rehearsal.streams)
    deadline = time.monotonic() + 610
    while time.monotonic()<deadline:
        wait(5000)
    passed = True
    cases = [('B',35),('A',35)]
    if kind == 'direct':
        cases.extend([('B',3),('A',12)])
    for i,(side,seconds) in enumerate(cases,1):
        short = seconds < 35
        label = kind+str(i)
        caps = {k:capture(k,label) for k in pages}
        installed = []
        p = pages[side]
        try:
            wait(9500)
            rehearsal.witness(pages,label+"-before",caps)
            pre = state('pre'+str(i))
            old = pre[side]['routes']
            checks = dict(before=correct(pre), signal_connected=p.evaluate('beginCut()') > 0)
            if not short:
                checks['expired'] = all(-9999 < r['ttl'] < 0 for r in old)
            ports = inbound_ports(side)
            cut = time.time()
            try:
                for exe in ['iptables','ip6tables']:
                    for port in ports:
                        args=['INPUT','-p','udp','--dport',port,'-j','DROP']
                        subprocess.run(['sudo',exe,'-w','3','-I',*args],check=True)
                        installed.append((exe,args))
                rule(True,side,[])
                p.context.set_offline(True)
                if not short:
                    print(label, 'explicit signal closes', p.evaluate('cutSignal()'), flush=True)
                wait(seconds*1000)
                during = state('blocked'+str(i))[side]
            finally:
                online = time.time()
                for exe,args in installed:
                    subprocess.run(['sudo',exe,'-w','3','-D',*args],check=True)
                rule(False,side,[])
                p.context.set_offline(False)
            wait(18000)
            rehearsal.witness(pages,label+"-after",caps)
        finally:
            finish(caps)
        post = state('post'+str(i))
        checks['after'] = correct(post)
        if short:
            for k in pages:
                before = {r['id'] for r in pre[k]['routes']}
                checks['same_pc_'+k] = before == {r['id'] for r in post[k]['routes']}
                trace = post[k]['timeline'][0 if k == side else len(pre[k]['timeline']):]
                checks['no_new_pc_'+k] = not any(e == 'new' for _,e,_ in trace)
        else:
            failed = {n for n,s in during['changes'][len(pre[side]['changes']):] if s in ('failed','closed')}
            failed.update(during['closed'])
            # A blocked close handshake can remain CLOSING until packets flow again.
            # Media must still be failed/closed BEFORE unblocking.
            checks['signal_retiring'] = during['signalRetiring']
            checks['signal_closed'] = post[side]['signalGone']
            checks['new_signal'] = post[side]['newSignal']
            checks['retired'] = {r['id'] for r in old} <= failed
            checks['fresh'] = all(r['ttl']>0 and r['gen'] not in {x['gen'] for x in old}
                                  for r in post[side]['routes'])
        for k,panel in zip(('A','B'),(h,g)):
            checks['mic_'+k] = button(panel,'关闭麦克风').is_visible()
        print(label, 'seconds', seconds, 'checks', checks, 'relative-ms',
              [(round(t-online*1000),e,n) for t,e,n in post[side]['timeline']],flush=True)
        good = all(checks.values())
        for k in pages:
            try:
                start=one([e for e in events if e.get('label')==label and e.get('side')==k], 'record')['time']
                end=one([e for e in events if label+k in e.get('files',[])], 'record-end')['time']
                x=caps[k][0].read()
                require(abs((end-start)/1000-len(x)/rate)<0.15,'recording clock drift')
                measure(x,cut-start/1000,online-start/1000,k)
            except ValueError as e:
                print(label,k,str(e)[:80], flush=True)
                good = False
        print(label,'pass',good,flush=True)
        passed &= good
        wait(8000)
    require(passed, "expiry recovery failed")
    rehearsal.transition(pages,[h,g],button,wait,capture,finish,rehearsal.control)
