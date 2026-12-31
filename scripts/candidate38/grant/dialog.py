import os,subprocess,time,sys
import ApplicationServices as ax
from AppKit import NSWorkspace
assert os.environ["RUNNER_ENVIRONMENT"]=="github-hosted"
def attr(obj,key):
    rc,v=ax.AXUIElementCopyAttributeValue(obj,key,None)
    return v if rc==0 else None
def walk(obj,depth=0):
    yield obj
    if depth<10:
        for child in attr(obj,"AXChildren") or []:
            yield from walk(child,depth+1)
def choose(label):
    for _ in range(100):
        time.sleep(.5)
        for app in NSWorkspace.sharedWorkspace().runningApplications():
            if app.bundleIdentifier() not in ("com.apple.SecurityAgent","com.apple.CoreServices.SecurityAgent","com.apple.LocalAuthenticationRemoteService"):continue
            a=ax.AXUIElementCreateApplication(app.processIdentifier())
            for w in attr(a,"AXWindows") or []:
                nodes=list(walk(w))
                if not any("JijiDisposableGrant38" in str(attr(x,"AXValue")) for x in nodes if attr(x,"AXRole")=="AXStaticText"):continue
                buttons=[x for x in nodes if attr(x,"AXRole")=="AXButton" and attr(x,"AXTitle")==label]
                if len(buttons)!=1:continue
                if label=="Allow" and not attr(buttons[0],"AXEnabled"):
                    raise RuntimeError("system requires manual authorization")
                assert ax.AXUIElementPerformAction(buttons[0],"AXPress")==0
                print("SYSTEM",label,flush=True)
                return
    raise RuntimeError("no matching disposable fixture dialog")
p=subprocess.Popen(sys.argv[1:],stdout=subprocess.PIPE,stderr=subprocess.STDOUT,text=True)
try:
    for line in p.stdout:
        if "READY deny" in line:choose("Deny")
        elif "READY allow" in line:choose("Allow")
        elif any(s in line for s in ("PASS ","test result:","error[","panicked at","error: could not")):print(line.strip()[:180],flush=True)
    sys.exit(p.wait())
finally:
    if p.poll() is None:p.terminate()
