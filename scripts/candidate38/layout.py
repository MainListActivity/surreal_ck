import os,time,subprocess as sp,sys,tempfile
from pathlib import Path
from PIL import Image,ImageChops
dest=Path('views');dest.mkdir(exist_ok=True)
mode=sys.argv[1]
base=Path(os.environ['CARGO_TARGET_DIR'])/'debug/examples'
def run(*a):
    return sp.check_output(list(map(str,a)),text=True).strip()
cases=[("home","member_dialogs_formal",["--new"],322,55,"open=new"),("assistant","assistant_dialog",[],176,776,None),("menu","assistant_dialog",[],36,776,"state=Some(Faces)"),("file","file_index",["--side"],335,53,"file-index-fixture:scope=conversation")]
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
            run("xdotool","windowsize",win,360,822)
            run("xdotool","windowfocus","--sync",win)
            return win
        def snap(tag):
            run("xdotool","mousemove","--window",win,2,2)
            time.sleep(1.4)
            path=dest/f"{key}-{tag}.png"
            run("import","-silent","-window",win,path)
            im=Image.open(path).convert("RGB")
            assert im.size==(360,822)
            return im
        def click(a,b):
            run("xdotool","mousemove","--window",win,a,b,"click",1)
            time.sleep(.6)
        def check(a,tag):
            b=Image.open(dest/f"{key}-base{tag}.png").convert("RGB")
            diff=sum(rgb!=(0,0,0) for rgb in ImageChops.difference(a,b).getdata())
            print("DIFF",key,tag,diff,flush=True)
            if diff:errors.append(key+tag)
        for case in (["base"] if mode=="base" else ["open","close","saved"]):
            proc=launch(["--first-chat"] if case in ("open","close") else [])
            try:
                win=window(proc)
                shot=snap(case)
                if case in ("open","close"):
                    offset=next((row-22 for row in range(22,200) if shot.getpixel((0,row))!=(255,246,211)),0)
                    print("HEIGHT",key,offset)
                    assert offset>25
                    if case=="close":
                        click(326,22+offset//2)
                        shot=snap("dismissed")
                        offset=0
                else:offset=0
                if case in ("close","saved"):check(shot,"")
                click(x,y+offset if key in ("home","file") else y)
                if key=="file":click(140,167+offset)
                panel=snap(case+"-active")
                if case in ("close","saved"):check(panel,"-active")
                if "unexpected-command" in log.read_text() or (witness and witness not in log.read_text()):errors.append((key,case,witness))
                if not ImageChops.difference(shot,panel).getbbox():errors.append((key,case,"unchanged"))
            finally:
                proc.terminate();proc.wait(timeout=10)
print("ERRORS",errors)
assert not errors
