import os,time,subprocess as sp,sys,tempfile
from pathlib import Path
from PIL import Image,ImageChops
dest=Path('views');dest.mkdir(exist_ok=True)
mode=sys.argv[1]
base=Path(os.environ['CARGO_TARGET_DIR'])/'debug/examples'
def run(*a):
    return sp.check_output(list(map(str,a)),text=True).strip()
cases=[(str(w),"member_dialogs_formal",["--new"],w-38,55,None) for w in (360,390)]
errors=[]
for key,name,opts,x,y,witness in cases:
    with tempfile.TemporaryDirectory() as h:
        runtime=Path(h)/"runtime";runtime.mkdir(mode=0o700)
        env=dict(HOME=h,PATH=os.environ["PATH"],DISPLAY=os.environ["DISPLAY"],XAUTHORITY=os.environ["XAUTHORITY"],XDG_RUNTIME_DIR=str(runtime),LANG="C.UTF-8",GDK_BACKEND="x11",GDK_SCALE="1",GDK_DPI_SCALE="1",GSETTINGS_BACKEND="memory",GTK_USE_PORTAL="0",NO_AT_BRIDGE="1")
        log=Path(h)/'app.log'
        def launch(extra):
            with log.open('wb') as out:
                return sp.Popen([base/("collaboration_"+name+"_preview"),"--size","360x800",*opts,*extra],env=env,stdout=out,stderr=sp.STDOUT)
        def window(p):
            for _ in range(150):
                try:
                    win=run("xdotool","search","--onlyvisible","--all","--pid",p.pid,"--name","^吉吉").splitlines()[0]
                    break
                except Exception:time.sleep(.2)
            else:raise RuntimeError("window")
            run("xdotool","windowsize",win,int(key),822)
            run("xdotool","windowfocus","--sync",win)
            return win
        def snap(tag):
            run("xdotool","mousemove","--window",win,2,2)
            time.sleep(1.4)
            path=dest/f"{key}-{tag}.png"
            run("import","-silent","-window",win,path)
            im=Image.open(path).convert("RGB")
            assert im.size==(int(key),822)
            return im
        def click(a,b):
            run("xdotool","mousemove","--window",win,a,b,"click",1)
            time.sleep(.6)
        proc=launch(["--unknown"])
        try:
            win=window(proc)
            snap(mode+"-home")
            click(x,y)
            snap(mode+"-menu")
            click(x-108,115)
            shot=snap(mode)
            gold=sum(r>240 and 185<g<236 and b<113 for r,g,b in shot.crop((0,0,int(key),350)).getdata())
            print("PANEL",key,mode,gold,flush=True)
            if gold<500:errors.append(key)
        finally:
            proc.terminate();proc.wait(timeout=10)
assert not errors,errors
