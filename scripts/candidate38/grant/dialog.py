"""Exercise the two system choices only for our disposable keychain and synthetic item."""
import os, subprocess, time, sys, secrets, signal
from pathlib import Path
import ApplicationServices as ax
import Quartz
from AppKit import NSWorkspace

assert os.environ["RUNNER_ENVIRONMENT"] == "github-hosted"
label = "JijiDisposableGrant38"
root = Path(os.environ["RUNNER_TEMP"])
keychain = root / "JijiGrantQA38.keychain-db"
assert not keychain.exists()
evidence = root / "grant-views"
evidence.mkdir(mode=0o700)
temporary = secrets.token_hex(18)

def security(*args):
    r = subprocess.run(["security", *args], capture_output=True, text=True)
    if r.returncode:
        raise RuntimeError("test keychain setup or cleanup: " + args[0])
    return r.stdout.strip().strip('"')

def attr(obj, key):
    rc, value = ax.AXUIElementCopyAttributeValue(obj, key, None)
    return value if rc == 0 else None

def walk(obj, depth=0):
    yield obj
    if depth < 10:
        for child in attr(obj, "AXChildren") or []:
            yield from walk(child, depth + 1)

def capture(pid, choice):
    windows = Quartz.CGWindowListCopyWindowInfo(Quartz.kCGWindowListOptionOnScreenOnly, 0)
    candidates = [w for w in windows if w.get("kCGWindowOwnerPID") == pid and
                  w["kCGWindowBounds"]["Width"] > 240 and w["kCGWindowBounds"]["Height"] > 100]
    if len(candidates) != 1:
        print("No unambiguous system window", choice, flush=True)
        return
    dest = evidence / (choice + ".png")
    result = subprocess.run(["screencapture", "-x", "-o", "-l", str(candidates[0]["kCGWindowNumber"]), str(dest)])
    print("System window capture", choice, result.returncode == 0 and dest.exists(), flush=True)

def choose(choice):
    for _ in range(80):
        time.sleep(.5)
        for app in NSWorkspace.sharedWorkspace().runningApplications():
            if app.bundleIdentifier() not in ("com.apple.SecurityAgent", "com.apple.CoreServices.SecurityAgent", "com.apple.LocalAuthenticationRemoteService"):
                continue
            pid = app.processIdentifier()
            a = ax.AXUIElementCreateApplication(pid)
            for w in attr(a, "AXWindows") or []:
                nodes = list(walk(w))
                content = " ".join(str(attr(x,"AXValue")) for x in nodes if attr(x,"AXRole")=="AXStaticText")
                if label not in content:
                    continue
                buttons = [x for x in nodes if attr(x,"AXRole")=="AXButton" and attr(x,"AXTitle")==choice]
                if len(buttons) != 1:
                    continue
                fields = [x for x in nodes if attr(x,"AXSubrole")=="AXSecureTextField"]
                print("Target dialog", choice, "secure fields", len(fields), flush=True)
                time.sleep(.7)
                capture(pid, choice)
                if choice=="Allow" and fields:
                    if len(fields)!=1 or "JijiGrantQA38" not in content:
                        raise RuntimeError("not the isolated QA keychain")
                    if ax.AXUIElementSetAttributeValue(fields[0],"AXValue",temporary)!=0:
                        raise RuntimeError("system requires manual test-keychain input")
                    time.sleep(.5)
                if not attr(buttons[0],"AXEnabled"):
                    raise RuntimeError("system requires manual authorization")
                assert ax.AXUIElementPerformAction(buttons[0],"AXPress")==0
                print("SYSTEM", choice, flush=True)
                return
    raise RuntimeError("no matching disposable fixture dialog")

old = security("default-keychain","-d","user")
p = None
seen = []
def expired(*_):
    raise TimeoutError("No recovery confirmation after system choice")
signal.signal(signal.SIGALRM, expired)
try:
    security("create-keychain","-p",temporary,str(keychain))
    security("default-keychain","-d","user","-s",str(keychain))
    security("unlock-keychain","-p",temporary,str(keychain))
    assert security("default-keychain","-d","user")==str(keychain)
    p = subprocess.Popen(sys.argv[1:],stdout=subprocess.PIPE,stderr=subprocess.STDOUT,text=True,start_new_session=True)
    for line in p.stdout:
        if "READY deny" in line:
            choose("Deny")
            signal.alarm(60)
        elif "READY allow" in line:
            choose("Allow")
            signal.alarm(60)
        elif "PASS denied original unchanged" in line or "PASS allowed existing row restored and searchable" in line:
            print(line.strip(), flush=True)
            seen.append(line)
        elif any(s in line for s in ("test result:","error[","panicked at","error: could not")):
            print(line.strip()[:180],flush=True)
    assert p.wait()==0 and len(seen)==2
    assert all((evidence/(choice+".png")).is_file() for choice in ("Deny","Allow"))
finally:
    signal.alarm(0)
    if p and p.poll() is None:
        os.killpg(p.pid,signal.SIGTERM)
    security("default-keychain","-d","user","-s",old)
    if keychain.exists():
        security("delete-keychain",str(keychain))
