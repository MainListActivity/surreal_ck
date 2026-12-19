"""Two jobs on a hosted CI VM; only synthetic local processes; no host deployment."""
import ctypes
import json
import subprocess
import os
import runpy
import sys
import time
from pathlib import Path

if os.geteuid() == 0:
    sys.exit("must run as DynamicUser")
if sys.argv[1] == "payload":
    if ctypes.CDLL(None).prctl(15, {"surrealdb":b"surreal","tikv":b"tikv-server","origin":b"bun"}[sys.argv[2]],0,0,0) != 0:
        sys.exit("failed to set fixture process name")
    memory = bytearray(12*1024*1024)
    until = time.monotonic()+50
    while time.monotonic()<until:
        for i in range(60000):
            memory[i] = i % 256
        time.sleep(.025)
elif sys.argv[1] == "mount-sample":
    mode, state = sys.argv[2], Path(sys.argv[3])
    samples = list(state.glob("*.jsonl"))
    if len(samples)!=1:
        sys.exit("expected one real sampler row")
    record = json.loads(samples[0].read_text())
    q, m = record["quality"], record["metrics"]
    same, used = record["rootDataSameFilesystem"], "data_used_pct" in m
    expected = {
        "private":(True,True,None),
        "unexpected-bind":(None,False,"data:mount_mismatch"),
        "expected-bind":(True,True,None),
        "separate":(False,True,None),
        "detached":(None,False,"data:mount_mismatch"),
        "no-host":(None,False,"mounts:host_mountinfo_unavailable"),
    }[mode]
    reason = (f"mounts:{q['mounts']}" if "mounts" in q else f"data:{q['data']}" if "data" in q else None)
    if (same,used,reason)!=expected or ("root_used_pct" in m)!=(mode!="no-host"):
        sys.exit(f"wrong disk classification {mode}: same={same} data={used} quality={reason}")
    if mode == "private":
        f = runpy.run_path(str(Path(__file__).with_name("sck-host-capacity")))
        target = Path(os.environ["SCK_CAPACITY_DATA_PATH"])
        proc = Path("/proc")
        host = f["visible_mount"](f["mount_table"](proc,"1/mountinfo",(Path("/"),target)),target)
        local = f["visible_mount"](f["mount_table"](proc,"self/mountinfo",(Path("/"),target)),target)
        if (host.point!=Path("/") or local.point==host.point or os.access(target,os.X_OK) or
                m["data_used_pct"]!=m["root_used_pct"]):
            sys.exit(f"fixture did not reproduce a masked private path: hostRoot={host.point == Path('/')} "
                     f"localViewDiffers={local.point != host.point} searchable={os.access(target,os.X_OK)}")
    print(f"isolation=github-hosted sampler={mode} nonroot=true same={same} dataMetricPresent={used} quality={reason}")
elif sys.argv[1] in ("seed", "report"):
    path = Path(sys.argv[2])
    exe = str(Path(__file__).with_name("sck-host-capacity"))
    if sys.argv[1] == "seed":
        t = int(time.time())//60*60 - 120
        f=runpy.run_path(exe)
        f["persist"](path,t,lambda prev: ({"v":1,"at":t,"metrics":{"load1":0.75},
                        "quality":{},"rootDataSameFilesystem":True},{"minute":t//60}))
        print("synthetic sample seeded privately by nonroot")
    else:
        def snapshot():
            return {p.name:(p.stat().st_mtime_ns,p.read_bytes()) for p in path.iterdir()}
        before=snapshot()
        j=json.loads(subprocess.check_output([sys.executable,"-I","-B",exe,"--state",str(path),
                                              "summary","--last-24h"]))
        if not (j["sampled"]==1 and j["missing"]==1439 and j["metrics"]["load1"]["p95"]==0.75 and
                j["metrics"]["load1"]["peak5"] is None and snapshot()==before):
            sys.exit("summary did not preserve existing state or unknown minutes")
        print("DynamicUser readback; existing files byte/mtime-identical; one minute present, 1439 missing")
else:
    f=runpy.run_path(str(Path(__file__).with_name("sck-host-capacity")))
    g=f["active_units"].__globals__
    g["UNITS"]={role:(sys.argv[1]+"-"+role+".service",) for role in g["COMM"]}
    grp=f["active_units"]()
    if not all(grp.values()):
        print("synthetic group result:",{k:"unavailable" if v is None else len(v) for k,v in grp.items()},
              "v2:",Path("/sys/fs/cgroup/cgroup.controllers").is_file(),
              "system.slice:",Path("/sys/fs/cgroup/system.slice").is_dir(),file=sys.stderr)
        sys.exit("fixture cgroups unavailable")
    p=Path("/proc")
    def ticks():
        found,quality=f["processes"](p,grp,os.sysconf("SC_PAGE_SIZE"))
        if quality or any(len(found.get(role,{}))!=1 for role in grp): sys.exit("cannot attribute workload")
        return {role:next(iter(samples.values()))[0] for role,samples in found.items()}
    record,_=f["collect"]({},"/","/",int(time.time()),time.clock_gettime(time.CLOCK_BOOTTIME))
    actual={role:record["metrics"].get(role+"_rss_bytes",0) for role in grp}
    if min(actual.values())<12*1024*1024: sys.exit("unrealistically small actual workload RSS")
    a=ticks()
    for _ in range(40):
        time.sleep(.12)
        b=ticks()
        if all(b[k]>a[k] for k in a):
            print("isolation=github-hosted DynamicUser(nonroot) cgroup-v2 attribution=ok",
                  "workloadRssBytes="+json.dumps(actual,sort_keys=True),
                  "cpuTickDeltas="+json.dumps({k:b[k]-a[k] for k in a},sort_keys=True))
            break
    else: sys.exit("not all synthetic workloads showed CPU progress")
