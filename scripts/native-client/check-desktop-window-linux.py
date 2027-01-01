#!/usr/bin/env python3
"""Actual GTK window-policy fixture under standard and small X11 monitors."""
import hashlib,json,os,re,subprocess,sys,tempfile,time
from pathlib import Path

binary,output=sys.argv[1:3]
out=Path(output);out.mkdir(parents=True,exist_ok=True)
def run(*args):
    return subprocess.check_output([str(x) for x in args],text=True).strip()
def geometry(target):
    data=run("xwininfo","-id",target) if target!="root" else run("xwininfo","-root")
    return tuple(int(re.search(rf"^\s*{k}:\s*(\d+)",data,re.M)[1]) for k in ("Width","Height"))
screen=geometry("root")
# GDK monitor geometry is logical, with a conservative (not exact work
# area) panel/decor reservation. X11 hints must really carry the GTK minimum.
available=(max(1,screen[0]-32),max(1,screen[1]-96))
initial=tuple(min(x,y) for x,y in zip(available,(1180,760)))
minimum=tuple(min(x,y) for x,y in zip(available,(800,560)))
log=out/f"linux-window-{screen[0]}x{screen[1]}.log"
with tempfile.TemporaryDirectory(prefix="jiji-window-") as tmp:
    runtime=Path(tmp)/"runtime";runtime.mkdir(mode=0o700)
    env={k:os.environ[k] for k in ("PATH","DISPLAY","XAUTHORITY") if k in os.environ}
    env.update(HOME=tmp,XDG_RUNTIME_DIR=str(runtime),LANG="C.UTF-8",GDK_BACKEND="x11",
               GDK_SCALE="1",GDK_DPI_SCALE="1",GSETTINGS_BACKEND="memory")
    with log.open("w") as trace:
        proc=subprocess.Popen([binary,"--window-policy-fixture"],env=env,stdout=trace,stderr=subprocess.STDOUT)
        try:
            def poll(fn,reason):
                for _ in range(80):
                    assert proc.poll() is None,"Actual native binary exited"
                    value=fn()
                    if value:return value
                    time.sleep(.2)
                raise AssertionError(reason)
            def find():
                p=subprocess.run(["xdotool","search","--pid",str(proc.pid),"--onlyvisible",
                                  "--name","^吉吉 · 团队协同$"],text=True,capture_output=True)
                return next(iter(p.stdout.splitlines()),None)
            window=poll(find,"Actual GTK window absent")
            assert run("xdotool","getwindowpid",window)==str(proc.pid)
            def hints():
                text=run("xprop","-id",window,"WM_NORMAL_HINTS")
                m=re.search(r"minimum size:\s*(\d+) by (\d+)",text)
                return tuple(map(int,m.groups())) if m else None
            native_min=poll(hints,"GTK native minimum-size hints absent")
            def client():
                matches=re.findall(r"window-policy-fixture:client:(\d+)x(\d+)",log.read_text(errors="replace"))
                dimensions=tuple(map(int,matches[-1])) if matches else (0,0)
                return dimensions if all(dimensions) else None
            root_client=poll(client,"Actual NSH root client dimensions absent")
            actual=geometry(window)
            decoration=tuple(actual[i]-root_client[i] for i in (0,1))
            path=out/f"linux-window-{screen[0]}x{screen[1]}.png"
            run("xdotool","windowfocus","--sync",window)
            assert run("xdotool","getwindowfocus")==window
            run("import","-silent","-window",window,path)
            assert run("identify","-format","%w %h",path)==f"{actual[0]} {actual[1]}"
            data={"sourceCommit":os.environ["EXPECTED_HEAD"],"monitorGeometry":screen,
                  "conservativeAvailable":available,"expectedDefaultContent":initial,
                  "actualX11Window":actual,"actualRootClient":root_client,"measuredDecoration":decoration,
                  "expectedMinContent":minimum,"actualNativeMinHint":native_min,
                  "sha256":hashlib.sha256(path.read_bytes()).hexdigest(),
                  "scope":"X11 no WM; actual GTK native hints, not user drag or exact Wayland work area"}
            (out/f"linux-window-{screen[0]}x{screen[1]}.json").write_text(json.dumps(data,indent=2)+"\n")
            print("linux-window-policy:"+json.dumps(data),flush=True)
            assert all(0<=decoration[i]<=(32,96)[i] for i in (0,1)),(decoration,actual,root_client)
            # The actual renderer content is not allowed to consume our
            # conservative reserve. Only measured window decoration may
            # explain differences between requested client and native hints.
            assert all(initial[i]-decoration[i]-1<=root_client[i]<=initial[i]+1 for i in (0,1)),(root_client,initial,decoration)
            assert all(minimum[i]-1<=native_min[i]<=minimum[i]+decoration[i]+1 for i in (0,1)),(native_min,minimum,decoration)
            assert all(native_min[i]<=actual[i]<=screen[i] for i in (0,1)),(actual,native_min,screen)
        finally:
            proc.terminate()
            try: proc.wait(timeout=5)
            except subprocess.TimeoutExpired: proc.kill();proc.wait()
