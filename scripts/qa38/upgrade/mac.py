"""Capture only the diagnostic client or the system authorization dialog."""
import subprocess
import Quartz as q
from pathlib import Path

def capture(pid,phase,kind):
    folder=Path('evidence')
    folder.mkdir(exist_ok=True)
    windows=q.CGWindowListCopyWindowInfo(q.kCGWindowListOptionOnScreenOnly,0)
    for w in windows:
        bounds=w.get('kCGWindowBounds',{})
        if bounds.get('Width',0)<220 or bounds.get('Height',0)<90: continue
        owner=w.get('kCGWindowOwnerName','')
        if kind=='authorization':
            if owner not in ('SecurityAgent','LocalAuthenticationRemoteService','authorizationhost','CoreServicesUIAgent'): continue
        elif w.get('kCGWindowOwnerPID')!=pid: continue
        target=folder/f'{phase}-{kind}-{w["kCGWindowNumber"]}.png'
        if target.exists(): continue
        print('window',phase,kind,owner if kind=='authorization' else 'client',flush=True)
        res=subprocess.run(['screencapture','-x','-o','-l',str(w['kCGWindowNumber']),str(target)],
                           stderr=subprocess.DEVNULL,timeout=5)
        print('capture',phase,kind,res.returncode,flush=True)
