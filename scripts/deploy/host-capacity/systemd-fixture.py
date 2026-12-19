"""Two jobs on a hosted CI VM; only synthetic local processes; no host deployment."""
import ctypes
import os
import runpy
import sys
import time
from pathlib import Path

if os.geteuid() == 0:
    sys.exit("must run as DynamicUser")
if sys.argv[1] == "payload":
    if ctypes.CDLL(None).prctl(15, b"bun",0,0,0) != 0:
        sys.exit("failed to set fixture process name")
    memory = bytearray(12*1024*1024)
    until = time.monotonic()+50
    while time.monotonic()<until:
        for i in range(60000):
            memory[i] = i % 256
        time.sleep(.025)
else:
    f=runpy.run_path(str(Path(__file__).with_name("sck-host-capacity")))
    g=f["active_units"].__globals__
    g["UNITS"]={"origin":(sys.argv[1],)}
    grp=f["active_units"]()
    if not grp["origin"]: sys.exit("fixture cgroup unavailable")
    p=Path("/proc")
    def ticks():
        found,quality=f["processes"](p,grp,os.sysconf("SC_PAGE_SIZE"))
        if quality or len(found.get("origin",{})) != 1: sys.exit("cannot attribute workload")
        [(count,rss)] = list(found["origin"].values())
        if rss < 12*1024*1024: sys.exit("unrealistically small RSS")
        return count
    a=ticks()
    for _ in range(20):
        time.sleep(.12)
        if ticks()>a:
            print("isolation=github-hosted DynamicUser(nonroot) cgroup-v2 attribution=ok RSS=ok CPU-delta=ok")
            break
    else: sys.exit("no CPU progress observed")
