"""6 种相邻大值：16MB 与 160MB 读取上限下的导出、恢复、内容核对与内存峰值。
用法：scripts/ci/tikv-drain-fixture.sh -- python3 -u scripts/diag/compare.py（需要 PD_BINARY、TIKV_BINARY、FORK_BINARY）"""
import base64,concurrent.futures as cf,json,os,random,re,statistics,subprocess,sys,threading,time,urllib.request
MAIN=18099; A="Basic "+base64.b64encode(b"root:root").decode()
def call(port,path,body=None,timeout=1800,**h):
    r=urllib.request.Request(f"http://127.0.0.1:{port}{path}",data=body,headers={"Authorization":A,"Accept":"application/json",**h},method="POST" if body is not None else "GET")
    try:
        with urllib.request.urlopen(r,timeout=timeout) as x: return x.read()
    except Exception as e: return ("FAIL "+type(e).__name__+" "+str(e)).encode()+(e.read()[:300] if hasattr(e,"read") else b"")
def hd(db,ns="main"): return {"surreal-ns":ns,"surreal-db":db}
import importlib.util,tempfile
from pathlib import Path
_sp=importlib.util.spec_from_file_location("up","scripts/deploy/surrealdb-upgrade.py"); up=importlib.util.module_from_spec(_sp); _sp.loader.exec_module(up)
def restorable(data):
    os.umask(0o077)
    with tempfile.TemporaryDirectory(dir="/tmp/w/scratch") as d:
        a=Path(d)/"a"; a.write_bytes(data); up.transform_export(a,Path(d)/"b"); return (Path(d)/"b").read_bytes()

import hashlib
def start(port,batch,dec):
    p=subprocess.Popen([os.environ["FORK_BINARY"],"start","--no-banner","--log","none","--user","root","--pass","root","--bind",f"127.0.0.1:{port}","--allow-all","tikv://127.0.0.1:2379"],env={**os.environ,"SURREAL_EXPORT_BATCH_SIZE":str(batch),"SURREAL_TIKV_GRPC_MAX_DECODING_MESSAGE_SIZE":str(dec),"SURREAL_QUOTA_WRITE_FENCE_DRAIN":"true"},stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
    for _ in range(90):
        if not call(port,"/health",timeout=3).startswith(b"FAIL"): return p
        time.sleep(1)
    raise SystemExit("not ready")
def hwm(p): return next(int(l.split()[1])//1024 for l in open(f"/proc/{p.pid}/status") if l.startswith("VmHWM"))
def stop(p): p.terminate(); p.wait(60)
M=1048576; MAXV=16777216-1000; D=160*M
cases={"adj3x5_7":[int(5.7*M)]*3,"adj2x9":[9*M]*2,"adj3x15":[15*M]*3,"max8":[MAXV]*8,"max24":[MAXV]*24,"mixed":[MAXV if i%3==0 else 500 for i in range(40)]}
call(MAIN,"/sql",b"DEFINE NAMESPACE IF NOT EXISTS e;")
def bad(o): return b'"ERR"' in o or b"FAIL" in o
for name,sizes in cases.items():
    call(MAIN,"/sql",f"USE NS e; DEFINE DATABASE {name}; USE DB {name}; DEFINE TABLE t;".encode())
    for i,n in enumerate(sizes):
        c=base64.b64encode(os.urandom(48)).decode()
        o=call(MAIN,"/import",("OPTION IMPORT;\nINSERT [{ id: t:%d, v: '%s' }];\n"%(i,(c*(n//64+1))[:n])).encode(),**hd(name,"e"))
        if bad(o): print("BENCH2 write failed",name,i,o[:200],flush=True)
port=18300
def digest(b):
    h=re.findall(rb"id: t:(\d+), v: '([^']*)'",b); return len(h),hashlib.sha256(repr(sorted((int(a),hashlib.sha256(v).hexdigest()) for a,v in h)).encode()).hexdigest()[:12]
ref={}
port+=1; p=start(port,1,16*M)
for name in cases: ref[name]=digest(call(port,"/export",**hd(name,"e")))
stop(p); print("BENCH2 ref",ref,flush=True)
for dec in (16*M,D):
    for name in cases:
        port+=1; p=start(port,8,dec); t=time.time(); e=call(port,"/export",**hd(name,"e")); dt=time.time()-t; d=digest(e); ok=d==ref[name]
        line=f"BENCH2 decode={dec//M}M batch=8 {name} export {'OK' if ok else 'FAILED'} {dt:.1f}s MB={len(e)/1e6:.0f} hwm={hwm(p)}MB"; stop(p)
        if ok:
            f=restorable(e); n=f"{name}_{dec//M}r"; call(MAIN,"/sql",f"DEFINE NAMESPACE IF NOT EXISTS r; USE NS r; DEFINE DATABASE {n};".encode())
            port+=1; q=start(port,8,dec); t=time.time(); o=call(port,"/import",f,**hd(n,"r")); line+=f" | restore {'ERR '+o[:220].decode(errors='replace') if bad(o) else 'ok'} {time.time()-t:.1f}s hwm={hwm(q)}MB"; stop(q)
            port+=1; q=start(port,1,16*M); line+=f" verify={digest(call(port,'/export',**hd(n,'r')))==ref[name]}"; stop(q)
        print(line,flush=True)
# 4 个库同时导出最坏批次的内存峰值
port+=1; p=start(port,8,D)
with cf.ThreadPoolExecutor(4) as ex: r=list(ex.map(lambda _:digest(call(port,"/export",**hd("max24","e")))==ref["max24"],range(4)))
print("BENCH2 4x parallel max24 ok",r,"hwm",hwm(p),"MB",flush=True); stop(p)
