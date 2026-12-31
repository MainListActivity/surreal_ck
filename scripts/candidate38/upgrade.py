"""Run once per side on disposable, dedicated GUI runners. No real user profiles."""
import argparse
import csv
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
from urllib.parse import urlsplit

import pyautogui as gui
from playwright.sync_api import sync_playwright

os.environ["OMP_THREAD_LIMIT"] = "1"
LOGIN = "在浏览器中登录"
COMPOSE = "输入消息"
PLATFORM = {"linux": "linux", "win32": "windows", "darwin": "macos"}[sys.platform]
ASSET = {"linux": "Jiji-linux-x64.tar.gz", "windows": "Jiji-windows-x64.exe",
         "macos": "Jiji-macos-universal.dmg"}[PLATFORM]


def require(condition, reason):
    if not condition:
        raise RuntimeError(reason)


def install(source, root, digest):
    package = source / ASSET
    with package.open("rb") as stream:
        require(hashlib.file_digest(stream, "sha256").hexdigest() == digest, "SHA256")
    if PLATFORM == "linux":
        with tarfile.open(package) as archive:
            archive.extractall(root, filter="data")
        return root / "Jiji/Jiji"
    if PLATFORM == "windows":
        return Path(shutil.copy2(package, root / "Jiji.exe"))
    mount = root / "mount"
    mount.mkdir(exist_ok=True)
    subprocess.run(["hdiutil", "attach", "-nobrowse", "-readonly", "-mountpoint", mount, package], check=True)
    try:
        app = root / "吉吉.app"
        subprocess.run(["ditto", mount / app.name, app], check=True)
        subprocess.run(["codesign", "--verify", "--deep", "--strict", app], check=True)
        sig=subprocess.run(["codesign","-dv","--verbose=4",app],capture_output=True,text=True,check=True)
        print("SIGNATURE",[line for line in sig.stderr.splitlines() if line.startswith(("CDHash=","Signature="))],flush=True)
        return app / "Contents/MacOS/surreal-collaboration"
    finally:
        subprocess.run(["hdiutil", "detach", mount], check=True)


def compact(s):
    return re.sub(r"[^a-z0-9\u4e00-\u9fff]", "", s.lower())


def login_button(image):
    thumb = image.convert('RGB')
    thumb.thumbnail((800, 800))
    w,h=thumb.size
    pix=thumb.load()
    boxes=[]
    for y in range(int(h*.17),int(h*.76)):
        xs=[]
        for x in range(w//5, w*3//4):
            r,g,b=pix[x,y]
            if r>238 and 185<g<238 and b<115:
                xs.append(x)
        if len(xs)<w*.022:
            continue
        if not boxes or boxes[-1][-1][0]+2 < y:
            boxes.append([])
        boxes[-1].append((y,min(xs),max(xs)))
    for box in boxes:
        x1=min(row[1] for row in box)
        x2=max(row[2] for row in box)
        y1,y2=box[0][0],box[-1][0]
        if 3.25<(x2-x1)/max(1,y2-y1)<4.65 and w*.055<x2-x1<w*.2:
            yield ((x1+x2)/2/w,(y1+y2)/2/h)


class Screen:
    def __init__(self):
        if PLATFORM=="linux":
            from PIL import Image
            self.image=Image.open(io.BytesIO(subprocess.check_output(["import","-silent","-window","root","png:-"]))).convert("RGB")
        else:
            self.image = gui.screenshot()
        self.scale = gui.size().width / self.image.width
        buf = io.BytesIO()
        original=self.image.convert("RGB")
        if stage == "exchange":
            original=original.convert("L").point(lambda v:255 if v>204 else 0)
        original.resize((self.image.width*2, self.image.height*2)).save(buf, format="PNG")
        self.extra=[]
        self.scale /= 2
        self.lines = self.recognize(buf, "11")
        self.block = self.lines if PLATFORM=="macos" else self.recognize(buf, "6") if stage not in ("login", "open-system-browser") else {}

    @staticmethod
    def recognize(buf, mode):
        if PLATFORM=="macos":
            import Vision
            from Foundation import NSData
            from PIL import Image
            w,h=Image.open(io.BytesIO(buf.getvalue())).size
            request=Vision.VNRecognizeTextRequest.alloc().init()
            request.setRecognitionLanguages_(["zh-Hans","en-US"])
            request.setUsesLanguageCorrection_(False)
            data=NSData.dataWithBytes_length_(buf.getvalue(),len(buf.getvalue()))
            handler=Vision.VNImageRequestHandler.alloc().initWithData_options_(data,{})
            ok,_=handler.performRequests_error_([request],None)
            require(ok,"Vision")
            lines={}
            for i,obs in enumerate(request.results()):
                x,y=obs.boundingBox().origin
                width,height=obs.boundingBox().size
                lines[i]=[dict(text=str(obs.topCandidates_(1)[0].string()),left=int(x*w),top=int((1-y-height)*h),width=int(width*w),height=int(height*h))]
            return lines
        result = subprocess.run(["tesseract", "stdin", "stdout", "-l", "chi_sim+eng", "--psm", mode, "-c", "tessedit_create_tsv=1"],
                                input=buf.getvalue(), capture_output=True, check=True, timeout=45)
        lines = {}
        require(b"level\tpage_num" in result.stdout, "missing OCR table")
        for row in csv.DictReader(io.StringIO(result.stdout.decode("utf-8-sig")), delimiter="\t", quoting=csv.QUOTE_NONE):
            if row["level"] != "5" or not row["text"]:
                continue
            key = tuple(row[k] for k in ("block_num", "par_num", "line_num"))
            lines.setdefault(key, []).append(row)

        return lines

    def action_buttons(self, send=False):
        # Yellow enabled controls only, excluding navigation and avatars.
        from PIL import ImageChops
        r,g,b=self.image.convert("RGB").split()
        mask=ImageChops.multiply(r.point(lambda v:255 if v>240 else 0), b.point(lambda v:255 if v<105 else 0))
        mask=ImageChops.multiply(mask,g.point(lambda v:255 if 185<v<235 else 0))
        w,h=mask.size
        x0=int(w*(.7 if send else .32))
        minimum,maximum=(1.35,1.95) if send else (2.45,4.8)
        rows=mask.crop((x0,0,w,h)).getprojection()[1]
        start=None
        for y,v in enumerate(rows+[0]):
            if v and start is None:
                start=y
            if not v and start is not None:
                box=mask.crop((x0,start,w,y)).getbbox()
                if box and minimum<(box[2]-box[0])/(y-start)<maximum and y-start>=18:
                    yield round((2*x0+box[0]+box[2])*self.scale),round((start+y)*self.scale)
                start=None

    def matches(self, label):
        if label == LOGIN:
            targets = list(login_button(self.image))
            if len(targets) == 1:
                x, y = targets[0]
                yield round(x * gui.size().width), round(y * gui.size().height)
                return
        for table in (getattr(self, "block", {}), self.lines):
            hits = list(self.find_in(table, label))
            if hits:
                yield from hits
                return

        if stage in ("invite","workspace","pages","logout","exchange"):
            if not self.extra:
                buf=io.BytesIO()
                orig=self.image.convert("L")
                if stage!="exchange":
                    orig=orig.point(lambda v:255 if v>204 else 0)
                orig.resize((orig.width*2,orig.height*2)).save(buf,format="PNG")
                self.extra=[self.recognize(buf,m) for m in ("6","11")]
            for table in self.extra:
                hits=list(self.find_in(table,label))
                if hits:
                    yield from hits
                    return

        if label == COMPOSE and stage=="exchange":
            # The same placeholder contains the English key name.
            for table in [self.block,self.lines,*self.extra]:
                hits=[(x,y) for x,y in self.find_in(table,"Enter") if x<gui.size().width*.56 and y>gui.size().height*.38]
                if len(hits)==1:
                    yield hits[0]
                    return

    def find_in(self, table, label):
        for words in table.values():
            chars = [(char, word) for word in words for char in compact(word["text"])]
            line = "".join(char for char, _ in chars).replace("吉吉客户端合成测试3","吉吉客户端合成测试a")
            if label == "连接团队会话":
                line = line.replace("主接团队会话","连接团队会话").replace("连按团队会话","连接团队会话")
            for match in re.finditer(re.escape(compact(label)), line):
                first, last = chars[match.start()][1], chars[match.end() - 1][1]
                x = (int(first["left"]) + int(last["left"]) + int(last["width"])) / 2
                y = int(last["top"]) + int(last["height"]) / 2
                yield round(x * self.scale), round(y * self.scale)

    def find(self, label):
        return next(self.matches(label), None)

    def click(self, label, near=None):
        hits = list(self.matches(label))
        if near and PLATFORM=="macos" and label=="进入此工作区":
            rows=list(self.matches(near))
            pairs=sorted((abs(y-v),x,y) for x,y in hits for u,v in rows if x>u and abs(y-v)<44)
            if pairs:
                gui.click(*pairs[0][1:])
                return
        if near:
            row = self.find(near)
            require(row, "missing target row")
            hits = sorted((hit for hit in hits if abs(row[1] - hit[1]) < 32),
                          key=lambda hit: abs(row[1] - hit[1]))
            if len(hits) > 1 and abs(row[1] - hits[0][1]) + 10 < abs(row[1] - hits[1][1]):
                hits = hits[:1]
        require(len(hits) == 1, "missing or ambiguous control")
        gui.click(*hits[0])

    def save(self, name):
        if PLATFORM=="macos":
            import Quartz
            from AppKit import NSWorkspace
            front=NSWorkspace.sharedWorkspace().frontmostApplication()
            if not current_pid:return
            wins=Quartz.CGWindowListCopyWindowInfo(Quartz.kCGWindowListOptionOnScreenOnly,0)
            for w in wins:
                if w.get("kCGWindowOwnerPID")==current_pid and w["kCGWindowBounds"]["Width"]>500:
                    subprocess.run(["screencapture","-x","-l",str(w["kCGWindowNumber"]),str(args.evidence/(name+".png"))],check=False)
                    break
            return
        if PLATFORM=="windows" and stage in ("workspace","invite","exchange","login"):
            import ctypes,psutil
            win=ctypes.windll.user32.GetForegroundWindow()
            pid=ctypes.c_ulong()
            ctypes.windll.user32.GetWindowThreadProcessId(win,ctypes.byref(pid))
            if pid.value and psutil.Process(pid.value).name().lower()=="jiji.exe" and ctypes.windll.user32.IsZoomed(win):
                if not any(self.find(k) for k in ("密码","localhost","127.0.0.1","https")):
                    shot=gui.screenshot()
                    if ctypes.windll.user32.GetForegroundWindow()==win:
                        shot.crop((0,0,shot.width,shot.height-80)).save(args.evidence/(name+".png"))
            return
        require(not self.find("密码") and not self.find("localhost") and not self.find("127.0.0.1"), "browser visible")
        if stage in ("workspace","invite","exchange","login") and PLATFORM=="linux":
            active=subprocess.check_output(["xdotool","getactivewindow","getwindowname"],text=True).strip()
            if "吉吉" in active or "Jiji" in active or "Surreal" in active:
                self.image.save(args.evidence / (name + ".png"))


def wait(label, seconds=65, scroll=False):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        time.sleep(.6)
        screen = Screen()
        if screen.find(label):
            return screen
        if scroll and screen.find("消息"):
            gui.scroll(-3, x=gui.size().width // 2, y=gui.size().height // 2)
    if stage in ("login", "workspace", "invite", "exchange", "pages", "logout"):
        screen.save("00-" + stage + "-diagnostic")
    raise RuntimeError("screen timeout")


def mac_authenticate(account):
    global stage
    import ApplicationServices as ax
    from AppKit import NSRunningApplication
    def get(obj,name):
        status, value = ax.AXUIElementCopyAttributeValue(obj, name, None)
        return value if status == 0 else None
    def nodes(obj, depth=0):
        yield obj
        if depth < 24:
            for child in get(obj, 'AXChildren') or []:
                yield from nodes(child, depth+1)
    def url(doc):
        return urlsplit(str(get(doc,'AXURL') or ''))
    def trusted(doc):
        loc = url(doc)
        return (loc.scheme,loc.netloc,loc.path)==('https','auth.maplayer.top','/login/ck')
    def current():
        active=get(ax.AXUIElementCreateSystemWide(),"AXFocusedApplication")
        if active is None:
            return None
        status,pid=ax.AXUIElementGetPid(active,None)
        return NSRunningApplication.runningApplicationWithProcessIdentifier_(pid) if not status else None
    subprocess.run(["open","-g","-a","Safari","about:blank"],check=True)
    time.sleep(3)
    stage = "mac-system-browser"
    print("AX supported", bool(ax.AXIsProcessTrusted()), flush=True)
    wait(LOGIN).click(LOGIN)
    seen=set()
    deadline=time.monotonic()+80
    while time.monotonic()<deadline:
        time.sleep(2)
        front=current()
        if not front:
            continue
        if str(front.bundleIdentifier())=="top.maplayer.collaboration" and stage=="mac-system-browser" and time.monotonic()>deadline-67:
            s=Screen()
            if s.find("进入此工作区") or s.find("打开连接设置") or s.find("连接团队会话"):return
        bundle=front.bundleIdentifier()
        if bundle not in seen:
            print("Foreground app",str(bundle),flush=True)
            seen.add(bundle)
        if bundle not in ('com.apple.Safari' ,'com.google.Chrome','com.microsoft.edgemac'):
            continue
        app=ax.AXUIElementCreateApplication(front.processIdentifier())
        window=get(app,'AXFocusedWindow')
        documents=[n for n in nodes(window) if get(n,'AXRole')=='AXWebArea'] if window else []
        state=(str(bundle),bool(window),len(documents),any(trusted(d) for d in documents))
        if state not in seen:
            seen.add(state)
            print("Browser, window, documents, IdP",state,flush=True)
        for doc in documents:
            dest=url(doc)
            if stage=="mac-loopback" and (dest.scheme,dest.netloc,dest.path)==('http','127.0.0.1:43123','/auth/callback'):
                gui.hotkey("command","h")
                return
            if stage!="mac-system-browser" or not trusted(doc):
                continue
            fields=[n for n in nodes(doc) if get(n,'AXRole')=='AXTextField']
            if len(fields)!=2 or get(fields[1],'AXSubrole')!='AXSecureTextField':
                continue
            stage="mac-input"
            for field,key in zip(fields,("email","password")):
                require(trusted(doc),"issuer")
                require(ax.AXUIElementSetAttributeValue(field,'AXFocused',True)==0,"focus")
                time.sleep(.35)
                require(trusted(doc) and get(field,'AXFocused'),"input focus")
                gui.hotkey("command","a")
                shifted=dict(zip("!@#$%_+","12345-="))
                for char in account[key]:
                    require(trusted(doc) and get(field,'AXFocused') and
                            current().processIdentifier()==front.processIdentifier(),"browser focus")
                    if char.isupper() or char in shifted:
                        gui.hotkey("shift",shifted.get(char,char.lower()),interval=.02)
                    else:
                        gui.press(char)
                if key=="email":
                    require(get(field,'AXValue')==account[key],"username input")
            require(trusted(doc) and get(fields[1],'AXFocused'),"focus")
            buttons=[n for n in nodes(doc) if get(n,"AXRole")=="AXButton" and
                     str(get(n,"AXTitle") or get(n,"AXDescription") or "").strip().lower() in ("登录","sign in","log in")]
            if len(buttons)==1:
                require(ax.AXUIElementPerformAction(buttons[0],"AXPress")==0,"login submit")
            else:
                gui.press("enter")
            print("Submitted login",len(buttons),flush=True)
            stage="mac-loopback"
            # Safari can show a password prompt instead of the loopback document.
            # Require the app itself to show its signed-in state.
            time.sleep(10)
            return
    raise RuntimeError("Mac sign-in not confirmed")


def windows_authenticate(account):
    global stage
    from pywinauto import Desktop
    from pywinauto.keyboard import send_keys
    import psutil
    stage = "system-login"
    wait(LOGIN).click(LOGIN)
    desktop = Desktop(backend="uia")
    deadline = time.monotonic() + 75
    seen = set()
    def trusted(doc):
        url = urlsplit(doc.iface_value.CurrentValue)
        return url.scheme == "https" and url.netloc == "auth.maplayer.top" and url.path == "/login/ck"
    while time.monotonic() < deadline:
        time.sleep(2)
        for win in desktop.windows(visible_only=True):
            if win.class_name() != "Chrome_WidgetWin_1":
                continue
            process = psutil.Process(win.process_id()).name().lower()
            if process not in ("chrome.exe", "msedge.exe"):
                continue
            docs = win.descendants(control_type="Document")
            state = (process, len(docs), len(win.descendants(control_type="Edit")))
            if state not in seen:
                print("Browser, documents, fields", state, flush=True)
                print("UI controls", [c.element_info.control_type for c in win.descendants()][:25], flush=True)
                for page in docs:
                    try:
                        loc = urlsplit(page.iface_value.CurrentValue)
                        print("IdP origin", loc.netloc == "auth.maplayer.top", "login", loc.path == "/login/ck", "scheme", loc.scheme in ("https", "http"), flush=True)
                    except Exception as exc:
                        print("Document URL unsupported", type(exc).__name__, flush=True)
                seen.add(state)
            for doc in docs:
                try:
                    if not trusted(doc):
                        continue
                except Exception:
                    continue
                edits = [e for e in doc.descendants(control_type="Edit") if e.is_visible()]
                if len(edits) != 2:
                    continue
                require(not edits[0].element_info.element.CurrentIsPassword and
                        edits[1].element_info.element.CurrentIsPassword, "credential field order")
                stage = "issuer-input"
                for field, key in zip(edits, ("email", "password")):
                    field.click_input()
                    require(trusted(doc) and field.has_keyboard_focus(), "issuer focus")
                    for char in account[key]:
                        require(trusted(doc) and field.has_keyboard_focus(),"issuer focus")
                        send_keys("{"+char+"}" if char in "{}^%+()~" else char, pause=.02, with_spaces=True)
                require(trusted(doc) and edits[1].has_keyboard_focus(), "issuer submit")
                gui.press("enter")
                stage = "await-loopback"
                for _ in range(45):
                    time.sleep(2)
                    for page in win.descendants(control_type="Document"):
                        try:
                            dest = urlsplit(page.iface_value.CurrentValue)
                        except Exception:
                            continue
                        if (dest.scheme, dest.netloc, dest.path) == ("http", "127.0.0.1:43123", "/auth/callback"):
                            win.minimize()
                            return
                raise RuntimeError("callback not seen")
    raise RuntimeError("IdP fields not available")


def authenticate(pw, profile, account):
    global stage
    stage = "browser-start"
    if PLATFORM == "linux":
        import select
        from urllib.parse import parse_qs
        browser = pw.chromium.launch(channel="chrome", headless=False, args=["--no-first-run"])
        context = browser.new_context(locale="zh-CN")
        stage = "open-system-browser"
        fd = os.open(Path.home() / "launch.fifo", os.O_RDWR | os.O_NONBLOCK)
        try:
            wait(LOGIN).click(LOGIN)
            require(select.select([fd], [], [], 40)[0], "missing browser request")
            url = os.read(fd, 16384).decode().strip()
        finally:
            os.close(fd)
        dest = urlsplit(url)
        require(dest.scheme == "https" and dest.netloc == "o.maplayer.top" and
                parse_qs(dest.query).get("redirect_uri") == ["http://127.0.0.1:43123/auth/callback"], "issuer")
        stage = "issuer-request"
        page = context.new_page()
        response = page.goto(url, wait_until="domcontentloaded")
        print("IdP HTTP", response.status, flush=True)
    else:
        # Only the disposable test browser started by this runner. Never inspect user tabs.
        marker = profile / "DevToolsActivePort"
        port, path = marker.read_text().splitlines()[:2]
        require(port.isdecimal() and re.fullmatch(r"/devtools/browser/[a-f0-9-]+", path), "test browser")
        browser = pw.chromium.connect_over_cdp(f"ws://127.0.0.1:{port}{path}")
        require(len(browser.contexts) == 1, "unexpected browser context")
        context = browser.contexts[0]
        require(len(context.pages) == 1 and context.pages[0].url == "about:blank", "unclean browser")
        stage = "open-system-browser"
        with context.expect_page(timeout=60000) as opened:
            wait(LOGIN).click(LOGIN)
        page = opened.value
    stage = "issuer-page"
    def trusted():
        target = urlsplit(page.url)
        return (target.scheme == "https" and target.netloc == "auth.maplayer.top"
                and target.path == "/login/ck")
    page.wait_for_url(re.compile(r"^https://auth\.maplayer\.top/login/ck(?:[?#]|$)"),
                      timeout=45000, wait_until="domcontentloaded")
    for kind, selector in (("email", 'input[autocomplete="username"]'), ("password", 'input[type=password]')):
        field = page.locator(selector + ':visible')
        field.wait_for()
        require(trusted(), "issuer")
        field.press_sequentially(account[kind])
    require(trusted(), "submit issuer")
    stage = "loopback"
    with page.expect_request(lambda r: r.url.split("?")[0] == "http://127.0.0.1:43123/auth/callback",
                             timeout=90000) as returned:
        page.locator('button[type=submit]:visible').click()
    require(returned.value.response() is not None, "loopback not delivered")
    if not page.is_closed():
        page.close()
    global web_state
    if phase=="restart" and partner=="c" and os.getenv("PHONE")!="true":web_state=context.storage_state()
    browser.close()

def file_buttons(image):
    from PIL import ImageChops
    r,g,b=image.convert("RGB").split()
    mask=ImageChops.multiply(r.point(lambda v:255 if v>240 else 0), b.point(lambda v:255 if v<105 else 0))
    mask=ImageChops.multiply(mask,g.point(lambda v:255 if 185<v<235 else 0))
    def spans(flags):
        start=None
        for i,flag in enumerate(flags+[0]):
            if flag and start is None:
                start=i
            if not flag and start is not None:
                yield start,i
                start=None
    left,top0=(0,490) if PLATFORM=="windows" else (100,620)
    panel=mask.crop((left,top0,650,990))
    for top,bottom in spans(panel.getprojection()[1]):
        if 26<=bottom-top<=42:
            for left,right in spans(panel.crop((0,top,panel.width,bottom)).getprojection()[0]):
                if 50<=right-left<=160:
                    yield ((0 if PLATFORM=="windows" else 100)+(left+right)//2,top0+(top+bottom)//2,right-left)


def transfer_pair():
    import hashlib
    from pathlib import Path
    if PLATFORM=="linux":
        window_id=subprocess.check_output(["xdotool","getactivewindow"]).strip()
        subprocess.run(["xdotool","windowmove",window_id,"100","30","windowsize",window_id,"1120","930"],check=True)
    time.sleep(1)
    def wait_offer(sender):
        deadline=time.monotonic()+180
        captured=False
        while time.monotonic()<deadline:
            screen=Screen()
            if screen.find("选择位置并接收"):
                return screen,screen.find("选择位置并接收")
            if screen.find(args.nonce+".bin") or screen.find("131071"):
                accept=[(x,y) for x,y,width in file_buttons(screen.image) if 115<=width<=150]
                if len(accept)==1:
                    return screen,accept[0]
            if not captured and (screen.find("对方请求发送文件") or screen.find("接收请求")):
                screen.save(sender+"-pending")
                captured=True
            gui.moveTo(325,min(gui.size().height-64,875))
            gui.scroll(-6)
            time.sleep(.6)
        screen.save(sender+"-offer-timeout")
        raise RuntimeError("offer not visible")
    def select_path(path, label):
        time.sleep(2)
        if PLATFORM=="windows":
            from pywinauto import Desktop
            dialog=Desktop(backend="win32").window(process=current_pid,class_name="#32770")
            dialog.wait("visible enabled",timeout=18)
            dialog.set_focus()
            dialog.child_window(class_name="Edit",found_index=0).set_edit_text(str(path))
            dialog.child_window(control_id=1).click_input()
            dialog.wait_not("visible",timeout=16)
            return
        Screen().save(label+"-dialog")
        active=subprocess.check_output(["xdotool","getactivewindow","getwindowname"],text=True).strip()
        require(active and ("文件" in active or "Open" in active or "Save" in active), "file dialog")
        window=subprocess.check_output(["xdotool","getactivewindow"]).strip()
        def changed():
            return subprocess.check_output(["xdotool","getactivewindow"]).strip()!=window
        def key(keys):
            require(not changed(),"picker focus changed")
            subprocess.run(["xdotool","key","--clearmodifiers",keys],check=True)
            time.sleep(.8)
        def confirm():
            key("Return")
            time.sleep(.8)
            return changed()
        def paste(value):
            subprocess.run(["xclip","-selection","clipboard"],input=str(value).encode(),check=True)
            key("ctrl+a")
            key("BackSpace")
            key("ctrl+v")
        if path.exists():
            key("alt+Home")
            key("ctrl+l")
            paste(path)
            Screen().save(label+"-location")
            if confirm():
                return
            if confirm():
                return
            key("Escape")
            if changed():
                raise RuntimeError("file selection cancelled")
            key("alt+Home")
            # Click the row of the synthetic file, never a match in chat.
            screen=Screen()
            hits=list(screen.matches(path.name)) or list(screen.matches("131.1 kB"))
            rows=[(x,y) for x,y in hits if 450<x<1100 and 420<y<1000]
            require(rows,"missing fixture row")
            gui.doubleClick(*max(rows,key=lambda hit:hit[1]),interval=.12)
            time.sleep(2)
            if changed():
                return
        else:
            # GTK starts with focus on the suggested filename.
            paste(path)
            Screen().save(label+"-destination")
        if confirm():
            return
        if not changed():
            geometry=subprocess.check_output(["xdotool","getwindowgeometry","--shell",window],text=True)
            box=dict(line.split("=",1) for line in geometry.splitlines() if "=" in line)
            require(700<int(box["WIDTH"])<950 and 275<int(box["HEIGHT"])<700,"unexpected GTK chooser")
            gui.click(int(box["X"])+int(box["WIDTH"])-36,int(box["Y"])+int(box["HEIGHT"])-24)
            time.sleep(2)
        if changed():
            return
        Screen().save(label+"-picker-stuck")
        raise RuntimeError("picker did not close")
    for sender in "ab":
        data=hashlib.shake_256((sender+args.nonce).encode()).digest(131071)
        digest=hashlib.sha256(data).hexdigest()
        file=Path.home()/("zz-test-"+sender+"-"+args.nonce+".bin")
        require(not file.exists(),"destination collision")
        if args.role==sender:
            file.write_bytes(data)
            print("Sending",sender,len(data),digest,flush=True)
            screen=wait("选择文件",90,True)
            screen.save(sender+"-panel")
            screen.click("选择文件")
            select_path(file,sender)
            screen=wait("待发送",40,True)
            screen.save(sender+"-source")
            require(screen.find("zz-test-"+sender) or screen.find(args.nonce+".bin"),"source label")
            row=screen.find("选择文件")
            require(row,"file control row")
            # The explanatory note repeats the button text. Check both enabled buttons on the same row.
            controls=[(x,y) for x,y,width in file_buttons(screen.image) if abs(y-row[1])<16 and 78<=width<=98]
            require(len(controls)==2 and 87<controls[1][0]-controls[0][0]<106,"file actions")
            gui.click(*controls[1])
            screen=wait("对方已校验",150,True)
            screen.save(sender+"-ack")
            print("Confirmed by recipient",sender,flush=True)
        else:
            screen,accept=wait_offer(sender)
            screen.save(sender+"-offer")
            gui.click(*accept)
            select_path(file,sender)
            screen=wait("已校验并保存",50,True)
            screen.save(sender+"-saved")
            received=file.read_bytes()
            require(received==data,"file mismatch")
            print("Verified received bytes",args.role,len(received),hashlib.sha256(received).hexdigest(),flush=True)
        time.sleep(5)


from types import SimpleNamespace
import traceback
stage="setup"
role=sys.argv[1]
group=os.getenv("GROUP")=="1"
assert role in (("a","b","c") if group else ("a","b")) and os.environ.get("RUNNER_ENVIRONMENT")=="github-hosted"
account=json.loads(Path(os.environ.pop("JIJI_FIXTURE_FILE")).read_text())
baseline=os.getenv("BASELINE")=="true"
keycheck=os.getenv("KEYCHECK")=="true"
paired=os.getenv("PAIR")=="true"
partner=os.environ.get("PEER","c")
assert account["email"]=="qa-jiji-cand-1230-"+("a" if role=="a" else partner)+"@qa.maplayer.top"
account={'email':account['email'],'password':account['pass']}
where=Path(os.environ["RUNNER_TEMP"])/("installed-"+role)
where.mkdir(exist_ok=True)
home=Path.home()
chat={"linux":Path(os.environ.get("XDG_DATA_HOME","."))/"top.maplayer.collaboration/chat","windows":Path(os.environ.get("LOCALAPPDATA","."))/"SurrealCollaboration/chat","macos":home/"Library/Application Support/top.maplayer.collaboration/chat"}[PLATFORM]
def audit():
    rows=list(chat.rglob("*.json"))
    files=list(chat.rglob("*.file"))
    print("ARCHIVE",phase,role,"vault",(chat/".vault").is_file(),"messages",len(rows),"files",len(files),"sealed",sum(p.open("rb").read(4)==b"JJH2" for p in rows+files),flush=True)
def sync(mark,peer=True):
    if PLATFORM!="linux" or paired:return
    base=Path(os.environ["RUNNER_TEMP"])
    (base/(phase+"-"+mark+"-"+role)).touch()
    if not peer:return
    other="b" if role=="a" else "a"
    for _ in range(300):
        if (base/(phase+"-"+mark+"-"+other)).exists():return
        if (base/(phase+"-end-"+other)).exists() and mark!="end":raise RuntimeError("peer stopped")
        time.sleep(1)
    raise RuntimeError("peer wait")
def verify_switch():
    global stage
    stage="workspace"
    def header(label):
        time.sleep(3)
        s=Screen()
        s.save(label+"-start")
        matches=[xy for k in ("cand测试"+label,"测试"+label,"cand测试","cand") for xy in s.matches(k) if xy[0]<gui.size().width*.3 and xy[1]<gui.size().height*.26]
        require(matches,"workspace label")
        gui.click(*matches[0])
        p=wait("退出登录",18)
        p.save(label+"-account")
        return p
    panel=header("a")
    for dest in (partner,"a"):
        label=next((k for k in ("cand测试"+dest,"测试"+dest,"cand1230"+dest) if any(x>gui.size().width*.45 for x,y in panel.matches(k))),None)
        require(label,"target missing")
        candidates=[(abs(y-v),u,v) for x,y in panel.matches(label) for u,v in panel.matches("进入此工作区") if x>gui.size().width*.45 and u>x and abs(y-v)<38]
        require(candidates,"button")
        gui.click(*min(candidates)[1:])
        time.sleep(9)
        s=Screen();s.save("switch-"+dest)
        if s.find("关闭账号面板"):s.click("关闭账号面板")
        time.sleep(2)
        s=Screen();s.save("home-"+dest)
        require(any(x<gui.size().width*.3 for k in ("cand测试"+dest,"测试"+dest) for x,y in s.matches(k)),"wrong workspace")
        require(not any(s.find(v+args.nonce) for v in ("32","84","zz-test-a-","zz-test-b-")),"foreign content")
        print("WORKSPACE HOME",dest,"no prior rows",flush=True)
        if dest!= "a":
            if s.find("文件"):
                hits=[xy for xy in s.matches("文件") if xy[0]<gui.size().width*.16 and xy[1]<gui.size().height*.72]
                if hits:
                    gui.click(*hits[0]);time.sleep(4)
                    f=Screen();f.save("foreign-files")
                    require(not f.find(args.nonce),"foreign receipt")
            panel=header(dest)
    panel=header("a")
    panel.click("退出登录")
    time.sleep(6)
    if PLATFORM=="windows":
        from pywinauto import Desktop
        Desktop(backend="win32").window(handle=app_hwnd).set_focus()
    elif PLATFORM=="macos":
        from AppKit import NSRunningApplication
        NSRunningApplication.runningApplicationWithProcessIdentifier_(current_pid).activateWithOptions_(3)
    else:
        subprocess.run(["xdotool","search","--onlyvisible","--pid",str(current_pid),"windowactivate"],check=False)
    stage="login"
    login=wait(LOGIN,20)
    login.save("signed-out")
    require(not login.find(args.nonce),"visible after logout")
    print("LOGOUT no prior rows",flush=True)

def check_mac_prompt():
    import ApplicationServices as ax
    from AppKit import NSWorkspace
    def attr(obj,key):
        rc,value=ax.AXUIElementCopyAttributeValue(obj,key,None)
        return value if rc==0 else None
    def walk(obj,d=0):
        yield obj
        if d<7:
            for child in attr(obj,"AXChildren") or []:yield from walk(child,d+1)
    for _ in range(14):
        front=NSWorkspace.sharedWorkspace().frontmostApplication()
        if front.bundleIdentifier()=="com.apple.SecurityAgent":
            app=ax.AXUIElementCreateApplication(front.processIdentifier())
            for win in attr(app,"AXWindows") or []:
                nodes=list(walk(win))
                if not any("top.maplayer.collaboration.history" in str(attr(x,"AXValue")) for x in nodes if attr(x,"AXRole")=="AXStaticText"):continue
                deny=[x for x in nodes if attr(x,"AXRole")=="AXButton" and attr(x,"AXTitle") in ("Deny","拒绝")]
                if len(deny)==1:
                    print("KEYCHAIN explicit deny",ax.AXUIElementPerformAction(deny[0],"AXPress")==0,flush=True)
                    return
        time.sleep(1)
    print("KEYCHAIN no matching denial dialog",flush=True)

def barrier(name,others="abc"):
    base=Path(os.environ["RUNNER_TEMP"])
    (base/(name+role)).touch()
    for _ in range(240):
        if all((base/(name+r)).exists() for r in others):return
        time.sleep(1)
    raise RuntimeError("group timeout")

def press_text(label,seconds=35):
    screen=wait(label,seconds)
    screen.save(label)
    screen.click(label)
    time.sleep(2)

def group_round():
    global stage
    win=subprocess.check_output(["xdotool","getactivewindow"]).strip()
    subprocess.run(["xdotool","windowmove",win,"60","25","windowsize",win,"1260","1490"],check=True)
    time.sleep(3)
    menu=Screen();menu.save("new-session")
    entries=[pt for pt in menu.matches("收到的邀请") if 400<pt[0]<1100]
    if not entries:
        entries=[pt for pt in menu.matches("连接设置") if 440<pt[0]<1100 and 480<pt[1]<940]
    if not entries:
        require(menu.find("连接团队会话") and menu.find("使用会议中继"),"new session")
        x,y=menu.find("连接团队会话")
        entries=[(x+233,y-142)]
    gui.click(*entries[0]);time.sleep(3)
    Screen().save("settings")
    wait("启用多会话",30,True).click("启用多会话")
    wait("添加直连通道").save("parallel")
    barrier("online")
    used=False
    for pair in ("ab","ac","bc"):
        if role in pair:
            if used:press_text("添加直连通道")
            used=True
        barrier("ready"+pair)
        time.sleep(6)
        if role==pair[0]:
            screen=Screen()
            screen.save("offer-"+pair)
            dest=pair[1]
            names=[pt for k in ("1230"+dest,"测试"+dest) for pt in screen.matches(k)]
            offers=[p for p in screen.matches("邀请") if any(abs(p[1]-y)<18 and abs(p[0]-x)<370 for x,y in names)]
            if not offers:
                top=screen.find("实际会话通道")
                end=screen.find("收到的实际邀请")
                if top and end:offers=[p for p in names if top[1]<p[1]<end[1]]
            require(len(offers)==1,"unique invite")
            gui.click(*offers[0])
        if role==pair[1]:press_text("接受邀请",75)
        barrier("paired"+pair)
        time.sleep(9)
        Screen().save("link-"+pair)
    if role=="a":
        for dest in "bc":
            s=Screen()
            top=s.find("创建在线群聊")
            bottom=s.find("确认创建")
            require(top and bottom,"roster")
            pts=[p for k in ("1230"+dest,"测试"+dest) for p in s.matches(k) if top[1]<p[1]<bottom[1]]
            require(pts,"member")
            gui.click(*pts[0]);time.sleep(2)
        press_text("确认创建")
    else:press_text("重新确认在线群聊",80)
    barrier("joined")
    time.sleep(8)
    press_text("关闭连接设置")
    s=Screen();s.save("sessions")
    groups=[p for p in s.matches("在线群聊") if p[0]<gui.size().width*.42]
    require(groups,"group filter")
    gui.click(*min(groups,key=lambda p:p[1]))
    time.sleep(2)
    s=Screen();s.save("group-list")
    rooms=[p for p in s.matches("在线群聊") if p[0]<gui.size().width*.34 and p[1]>min(g[1] for g in groups)+25]
    require(rooms,"group row")
    gui.click(*min(rooms,key=lambda p:p[1]));time.sleep(2)
    stage="exchange"
    s=wait(COMPOSE);s.save("room")
    barrier("room")
    messages=dict(zip("abc",["3612345678","4712345678","5812345678"]))
    s.click(COMPOSE);gui.write(messages[role],interval=.12);time.sleep(2);gui.press("enter")
    time.sleep(15)
    s=Screen();s.save("three")
    hits=[bool(s.find(x)) for x in messages.values()]
    print("GROUP",role,hits,flush=True)
    require(all(hits) and not s.find("发送失败"),"group delivery")
    barrier("delivered")

def header():
    s=Screen()
    if not s.find("关闭账号面板") and not s.find("清除当前账号"):
        if PLATFORM=="macos" and not any(s.find(k) for k in ("cand","测试a")):
            gui.press("esc");time.sleep(2);s=Screen();s.save("before-header")
        pts=[pt for k in ("cand测试","cand","测试a") for pt in s.matches(k) if pt[0]<gui.size().width*.3 and pt[1]<gui.size().height*.26]
        if not pts and PLATFORM=="windows" and s.image.size[0]==1024:pts=[(64,48)]
        if not pts and PLATFORM=="macos":
            from AppKit import NSWorkspace
            import Quartz
            require(NSWorkspace.sharedWorkspace().frontmostApplication().processIdentifier()==current_pid,"front")
            w=next(w for w in Quartz.CGWindowListCopyWindowInfo(Quartz.kCGWindowListOptionOnScreenOnly,0) if w.get("kCGWindowOwnerPID")==current_pid and w["kCGWindowBounds"]["Width"]>500)
            pts=[(w["kCGWindowBounds"]["X"]+68,w["kCGWindowBounds"]["Y"]+56)]
        require(pts,"account header")
        gui.click(*pts[0]);time.sleep(3)
    s=Screen();s.save("account")
    return s

def clear_account():
    s=header()
    for _ in range(6):
        for label in ("清除当前账号","全部本机记录"):
            if s.find(label):break
        else:
            gui.scroll(-4,x=int(gui.size().width*.79),y=int(gui.size().height*.66))
            time.sleep(1);s=Screen();continue
        s.save("clear-scope");s.click(label);break
    else:raise RuntimeError("account scope")
    for n in range(6):
        time.sleep(1)
        s=Screen();s.save("confirmation-"+str(n))
        if s.find("确认永久清除") and s.find("确认永久清除")[1]<gui.size().height*.77:
            s.click("确认永久清除")
            break
        gui.scroll(-6,x=int(gui.size().width*.79),y=int(gui.size().height*.62))
    else:raise RuntimeError("confirmation")
    time.sleep(3);Screen().save("cleared")
    remaining=snapshot()
    print("CLEAR",PLATFORM,"marker",any(chat.glob(".cleared-*")),"remaining",len(remaining),flush=True)
    require(any(chat.glob(".cleared-*")) and remaining=={Path(".vault"):before[Path(".vault")]},"clear readback")

def logout():
    from pywinauto import Desktop
    Desktop(backend="win32").window(handle=app_hwnd).set_focus()
    s=header()
    gui.scroll(15,x=int(gui.size().width*.79),y=int(gui.size().height*.6))
    time.sleep(2)
    s=Screen();s.save("exit-button")
    if s.find("退出登录"):s.click("退出登录")
    elif s.find("退出登"):s.click("退出登")
    else:
        require(s.image.size[0]==1024 and s.find("关闭账号面板"),"panel")
        r,g,b=s.image.getpixel((846,242))[:3]
        require(r>225 and 170<g<245 and b<140,"logout button")
        gui.click(868,242)
    time.sleep(6)
    from pywinauto import Desktop
    Desktop(backend="win32").window(handle=app_hwnd).set_focus()
    s=wait(LOGIN,20);s.save("logged-out")
    require(not s.find(args.nonce),"private content")
    print("WINDOWS LOGOUT OK",flush=True)

def meeting():
    s=Screen()
    if s.find("关闭账号面板"):s.click("关闭账号面板");time.sleep(2)
    elif s.find("清除当前账号"):gui.press("esc");time.sleep(2)
    nav=[p for p in Screen().matches("会议") if p[0]<gui.size().width*.18]
    require(nav,"meeting nav")
    gui.click(*nav[0]);time.sleep(3)
    s=Screen();s.save("home-meeting")
    for n in range(6):
        button=next((s.find(k) for k in ("在浏览器打开工作区会议","打开工作区会议","打开网页版会议","在浏览器打开") if s.find(k)),None)
        if button:
            gui.click(*button)
            break
        gui.scroll(-7,x=int(gui.size().width*.58),y=int(gui.size().height*.65))
        time.sleep(2);s=Screen();s.save("meeting-scroll-"+str(n))
    else:raise RuntimeError("web meeting")
    time.sleep(3)
    if PLATFORM=="macos":
        from AppKit import NSWorkspace
        import ApplicationServices as ax
        def read(el,attr):
            code,value=ax.AXUIElementCopyAttributeValue(el,attr,None)
            if not code:return value
        def urls(el,d=0):
            if read(el,"AXRole")=="AXWebArea":yield str(read(el,"AXURL"))
            elif d<20:
                for c in read(el,"AXChildren") or []:yield from urls(c,d+1)
        def web_urls():
            front=NSWorkspace.sharedWorkspace().frontmostApplication()
            if front.bundleIdentifier()!="com.apple.Safari":return []
            return list(urls(ax.AXUIElementCreateApplication(front.processIdentifier())))
    else:
        from pywinauto import Desktop
        def web_urls():
            found=[]
            for win in Desktop(backend="uia").windows(visible_only=True):
                if win.class_name()!="Chrome_WidgetWin_1":continue
                for doc in win.descendants(control_type="Document"):
                    try:found.append(doc.iface_value.CurrentValue)
                    except Exception:pass
            return found
    for _ in range(18):
        if any(re.fullmatch(r"https://l[.]maplayer[.]top/w/[^/?#]+/meeting/?",u.split("?")[0]) for u in web_urls()):
            b=Screen()
            if b.find("会议号") and b.find("加入"):
                print("WEB MEETING OK",PLATFORM,"workspace URL and join controls",flush=True)
                return
        time.sleep(1)
    raise RuntimeError("web meeting page")

def finish():
    global stage
    stage="workspace"
    for fn in [clear_account]+([meeting,logout] if PLATFORM=="windows" else [meeting]):
        try:fn()
        except Exception as ex:
            print("CHECK STOP",fn.__name__,type(ex).__name__,[f.lineno for f in traceback.extract_tb(ex.__traceback__) if f.filename==__file__],flush=True)
            fail.append(fn.__name__)
            Screen().save(fn.__name__+"-stop")

def scenario(exe):
    global stage,current_pid,app_hwnd,before
    proc=subprocess.Popen([str(exe)],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
    current_pid=proc.pid
    try:
        stage="login"
        time.sleep(6)
        require(proc.poll() is None,"exit")
        print("RUNNING",PLATFORM,phase,role,flush=True)
        if PLATFORM=="macos":subprocess.run(["open",str(exe.parents[2])],check=True)
        if PLATFORM=="windows":
            from pywinauto import Desktop
            win=Desktop(backend="win32").window(process=proc.pid,title_re=".*吉吉.*")
            win.maximize();win.set_focus();app_hwnd=win.handle
        wait(LOGIN,35).save("open")
        if group:
            for previous in "abc"[: "abc".index(role)]:
                for _ in range(145):
                    if (home.parent/("auth-"+previous)).exists():break
                    time.sleep(1)
                else:raise RuntimeError("auth order")
        elif role=="b":sync("login");time.sleep(4)
        if PLATFORM=="linux":
            with sync_playwright() as pw:authenticate(pw,None,account)
        elif PLATFORM=="windows":windows_authenticate(account)
        else:
            mac_authenticate(account)
            from AppKit import NSRunningApplication
            NSRunningApplication.runningApplicationWithProcessIdentifier_(proc.pid).activateWithOptions_(3)
            time.sleep(2)
        if group:(home.parent/("auth-"+role)).touch()
        if role=="a":sync("login",False)
        stage="workspace"
        print(phase,role,"callback",flush=True)
        marker=chat.parent/".local-chat-notice-dismissed"
        if phase in ("restart","reboot"):print("NOTICE retained",role,marker.is_file(),flush=True)
        for i in range(22):
            time.sleep(1)
            s=Screen()
            if i in (2,10):s.save("workspace-"+str(i))
            if phase!="old" and phase!="old_restart" and not marker.is_file() and any(s.find(x) for x in ("更早版本","加密保存在","收发记录","不受影响")):
                s.save("first-notice")
                names=[xy for xy in s.matches("关闭") if xy[0]>gui.size().width*.6 and xy[1]<gui.size().height*.37]
                if len(names)==1:
                    gui.click(*names[0]);time.sleep(2)
                    print("NOTICE closed",role,marker.is_file(),flush=True)
                    continue
            if s.find("连接团队会话"):break
            if PLATFORM=="macos" and marker.is_file():
                controls=[(x,y) for x,y in s.action_buttons() if x>gui.size().width*.42 and y>gui.size().height*.62]
                if len(controls)==1 and not s.find("进入此工作区"):
                    s.save("before-settings")
                    gui.click(*controls[0]);time.sleep(3)
                    Screen().save("after-settings")
                    continue
            if s.find("打开连接设置"):s.click("打开连接设置");continue
            if s.find("进入此工作区"):
                if s.find("正在切换") or s.find("完成前保留"):continue
                if role=="a" and len(list(s.matches("进入此工作区")))==1:
                    s.click("进入此工作区");time.sleep(5);continue
                for target in ("吉吉cand测试a","cand测试a","cand1230a"):
                    if s.find(target):
                        s.click("进入此工作区",target);time.sleep(3);break
                else:
                    if role=="a" and len(list(s.matches("进入此工作区")))==1:s.click("进入此工作区")
            elif s.find("关闭账号面板"):s.click("关闭账号面板")
        else:raise RuntimeError("workspace")
        s.save("workspace")
        print("SIGNED IN",phase,role,flush=True)
        if group:
            group_round()
            return
        if phase=="restart" and partner=="b":
            require(before==snapshot(),"archive changed")
            print("CIPHERTEXT PRESERVED, CROSS-SIGN AUTHORIZATION MANUAL",role,flush=True)
            if PLATFORM=="macos":
                if s.find("关闭连接设置"):s.click("关闭连接设置");time.sleep(3)
                finish()
            return
        stage="invite"
        if os.getenv("PHONE")=="true":
            for _ in range(500):
                if (Path(os.environ["RUNNER_TEMP"])/("failed-"+phase)).exists():raise RuntimeError("peer stopped")
                if (Path(os.environ["RUNNER_TEMP"])/("phone-"+phase)).exists():break
                time.sleep(1)
            else:raise RuntimeError("phone not ready")
        sync("ready")
        s.click("使用会议中继" if paired else "连接团队会话")
        if os.getenv("PHONE")=="true":
            wait("邀请此成员",55,True)
            (Path(os.environ["RUNNER_TEMP"])/("linux-"+phase)).touch()
        if role=="a" and os.getenv("PHONE")!="true":
            time.sleep(78 if paired and partner=="b" else 12)
            s=wait("邀请此成员",45,True)
            s.save("members")
            for label in ("cand测试"+partner,"cand1230"+partner,"测试"+partner,"1230"+partner):
                if s.find(label):
                    s.click("邀请此成员",label);break
            else:raise RuntimeError("member")
        else:
            s=wait("查看邀请详情",165,True)
            s.save("invitation")
            s.click("查看邀请详情")
            if PLATFORM=="macos":
                time.sleep(3)
                s=Screen()
                s.save("confirm")
                require(any(s.find(n) for n in ("cand1230a","1230a","测试a")),"sender")
                # Confirm buttons have the same 112x32 shape and an 8px gap.
                im=s.image.convert("RGB")
                step=s.scale*2
                def gold(x,y):
                    r,g,b=im.getpixel((round(x/step),round(y/step)))
                    return r>228 and 175<g<240 and b<124
                choices=[]
                for y in range(200,gui.size().height-10,3):
                    for x in range(66,gui.size().width-198,3):
                        if gold(x-43,y) and gold(x+43,y) and not gold(x+60,y) and gold(x+77,y) and gold(x+163,y) and not gold(x-61,y):
                            choices.append((x,y))
                require(choices and choices[-1][1]-choices[0][1]<40,"two invite controls")
                gui.click(*choices[len(choices)//2])
            elif PLATFORM=="windows" and phase!="old":
                time.sleep(4)
                s=Screen()
                require(any(s.find(n) for n in ("cand1230a","1230a","测试a")),"sender")
                require(s.image.size[0]==1024,"layout")
                def yellow(xx,yy):
                    r,g,b=s.image.getpixel((xx,yy))[:3]
                    return r>235 and 185<g<238 and b<120
                # Invitation IDs can wrap to two lines. Require two distinct
                # adjacent gold controls below the selected synthetic peer.
                rows=[yy for yy in range(470,660) if all(yellow(xx,yy) for xx in (26,123,151,248)) and not yellow(138,yy)]
                require(22<=len(rows)<=42 and rows[-1]-rows[0]<42,"paired confirm controls")
                x,y=76,(rows[0]+rows[-1])//2
                s.save("confirm")
                gui.click(x,y)
            else:
                s=wait("接受已选邀请",40,True)
                s.save("confirm")
                sender=partner if role=="a" else "a"
                require(any(s.find(n+sender) for n in ("cand测试","cand1230","测试","1230")),"sender")
                s.click("接受已选邀请")
        stage="exchange"
        if keycheck:
            time.sleep(12)
            for i in range(8):
                s=Screen();s.save("key-error-"+str(i))
                if s.find("secrettool") or s.find("libsecret"):
                    require(not (chat/".vault").exists(),"unexpected key")
                    print("KEY_ERROR",role,flush=True)
                    return
                time.sleep(3)
            raise RuntimeError("guidance")
        if phase not in ("old","old_restart"):
            time.sleep(7)
            s=Screen();s.save("accepted")
            if s.find("关闭连接设置"):s.click("关闭连接设置")
        s=wait(COMPOSE,80,True);s.save("connected")
        if phase=="old_restart":
            time.sleep(10)
            s=Screen();s.save("after-reconnect")
            assert not s.find("3223456789") and not s.find("8423456789")
            print("OLD_REOPEN",role,"prior messages absent",flush=True)
        if phase in ("restart","reboot"):
            for text in ["32"+os.environ["ROUND"],"84"+os.environ["ROUND"]]:require(s.find(text),"missing restart")
            print("RESTORED",role,flush=True)
            if os.getenv("PHONE")=="true":time.sleep(45)
            else:
                time.sleep(10)
                finish()
            return
        outgoing=("32" if role=="a" else "84")+args.nonce
        incoming=("84" if role=="a" else "32")+args.nonce
        s.click(COMPOSE);gui.write(outgoing,interval=.07);time.sleep(2)
        if phase in ("old","old_restart"):
            for _ in range(26):
                draft=Screen()
                buttons=[xy for xy in draft.action_buttons(True) if 0<xy[1]-s.find(COMPOSE)[1]<150]
                if len(buttons)==1:break
                time.sleep(1)
            else:raise RuntimeError("send disabled")
            draft.save("draft")
            gui.click(*buttons[0])
        else:
            Screen().save("draft")
            gui.press("enter")
        s=wait(incoming,60);s.save("both")
        require(s.find(outgoing) and not s.find("发送失败"),"delivery")
        print("BOTH",phase,role,flush=True)
        if role=="a":
            time.sleep(100)
        else:
            time.sleep(4)
            before=snapshot()
            audit()
            require(len(before)>=3 and Path(".vault") in before,"seed")
            finish()
    except Exception as ex:
        print("STOP",phase,role,stage,type(ex).__name__,[f.lineno for f in traceback.extract_tb(ex.__traceback__) if f.filename==__file__],flush=True)
        if stage in ("workspace","invite","exchange"):Screen().save("stop")
        raise
    finally:
        if proc.poll() is None:proc.terminate();proc.wait(15)
        audit()
fail=[]
def snapshot():
    return {x.relative_to(chat):hashlib.sha256(x.read_bytes()).digest() for x in chat.rglob("*") if x.is_file() and (x.suffix in (".file",".json") or x.name==".vault")}
for phase in (["group"] if group else ["seed"]):
    args=SimpleNamespace(role=role,nonce=os.environ["ROUND"],evidence=Path("evidence")/role/phase)
    args.evidence.mkdir(parents=True)
    source=Path("old" if phase=="new" else "packages")
    digest=(source/"SHA256SUMS.txt").read_text().split()[0].lower()
    print("PACKAGE",phase,role,digest,flush=True)
    if phase=="restart":
        before=snapshot()
        require(len(before)>=3 and (chat/".vault").is_file(),"no prior archive")
    exe=install(source,where,digest)
    if phase=="restart":require(snapshot()==before,"install altered history")
    audit()
    try:scenario(exe)
    except Exception:fail.append(phase)
    sync("end")
    time.sleep(4)
print("failed stages",fail)
sys.exit(bool(fail))
