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
    mount.mkdir()
    subprocess.run(["hdiutil", "attach", "-nobrowse", "-readonly", "-mountpoint", mount, package], check=True)
    try:
        app = root / "吉吉.app"
        subprocess.run(["ditto", mount / app.name, app], check=True)
        subprocess.run(["codesign", "--verify", "--deep", "--strict", app], check=True)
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
        self.block = self.recognize(buf, "6") if stage not in ("login", "open-system-browser") else {}

    @staticmethod
    def recognize(buf, mode):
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
        require(not self.find("密码") and not self.find("localhost") and not self.find("127.0.0.1"), "browser visible")
        self.image.save(args.evidence / (name + ".png"))


def rail_positions(screen):
    # shell.rs: wide rail 84, first tab 58x61, spacing 13.
    from PIL import ImageChops
    r,g,b=screen.image.convert("RGB").split()
    w,h=r.size
    def mask(band, value):
        return band.point(lambda x:255 if abs(value-x)<4 else 0)
    gold=ImageChops.multiply(ImageChops.multiply(mask(r,255),mask(g,218)),mask(b,70))
    grey=ImageChops.multiply(ImageChops.multiply(mask(r,245),mask(g,246)),mask(b,248))
    for i in range(int(w*.025),int(w*.24)):
        col=gold.crop((i,0,i+1,h)).getprojection()[1]
        y=next((y for y in range(int(h*.08),int(h*.32)) if col[y]),None)
        if y is None:
            continue
        right=i+1
        while right<w and gold.crop((right,y,right+1,y+8)).getbbox():
            right+=1
        if right-i<42:
            continue
        rows=gold.crop((i,0,right,h)).getprojection()[1]
        start=next((j+1 for j in range(y,-1,-1) if not rows[j]),0)
        end=next((j for j in range(y,h) if not rows[j]),h)
        left,_,right,_=gold.crop((0,start,right,end)).getbbox()
        center=(left+right)//2
        unit=(end-start)/61
        if not .8 < unit < 3 or abs((right-left)/unit-58)>5:
            continue
        tab_y=(start+end)/2
        side=int(center-37*unit)
        if side<0:
            continue
        rail=grey.crop((side,0,side+1,h)).getprojection()[1]
        bottom=next((j for j in range(round(tab_y),h) if not rail[j]),h)
        if bottom-tab_y<unit*360:
            continue
        scale=screen.scale*2
        return {name:(round(center*scale),round(pos*scale)) for name,pos in
                zip(("消息","会议","通讯录","文件","设置"),[tab_y+74*unit*j for j in range(4)]+[bottom-93*unit])}
    return {}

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
    if os.getenv("NEGATIVE_ONLY")=="yes":
        def note(response):
            if urlsplit(response.url).hostname=="auth.maplayer.top" and response.request.method=="POST":
                print("IdP form response status",response.status,flush=True)
        page.on("response",note)
        def reject(msg):
            for label in ("邮箱未验证","请验证邮箱","邮箱尚未验证","email not verified","verify your email","请先验证邮箱"):
                if label in msg.lower():
                    print("Explicit unverified-email rejection",label,flush=True)
        page.expose_function("checkRejection",reject)
        page.evaluate("""() => new MutationObserver(() => window.checkRejection(document.body.innerText)).observe(document.body,{childList:true,subtree:true})""")
    stage = "loopback"
    with page.expect_request(lambda r: r.url.split("?")[0] == "http://127.0.0.1:43123/auth/callback",
                             timeout=90000) as returned:
        page.locator('button[type=submit]:visible').click()
    require(returned.value.response() is not None, "loopback not delivered")
    if not page.is_closed():
        page.close()
    if os.getenv("MEETING_PAIR")=="yes":
        global qa_session
        qa_session=context.storage_state()
    browser.close()


def check_workspace(screen):
    require(screen.find("吉吉客户端合成测试a") and not screen.find("吉吉客户端合成测试b"),
            "wrong workspace")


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
    panel=mask.crop((180,620,650,970))
    for top,bottom in spans(panel.getprojection()[1]):
        if 26<=bottom-top<=42:
            for left,right in spans(panel.crop((0,top,panel.width,bottom)).getprojection()[0]):
                if 50<=right-left<=160:
                    yield (180+(left+right)//2,620+(top+bottom)//2,right-left)


def transfer_pair():
    import hashlib
    from pathlib import Path
    window_id=subprocess.check_output(["xdotool","getactivewindow"]).strip()
    subprocess.run(["xdotool","windowmove",window_id,"100","30","windowsize",window_id,"1120","930"],check=True)
    time.sleep(1)
    def wait_offer(sender):
        deadline=time.monotonic()+300
        captured=False
        while time.monotonic()<deadline:
            screen=Screen()
            if screen.find("选择位置并接收"):
                accept=[(x,y) for x,y,width in file_buttons(screen.image) if 115<=width<=150]
                if len(accept)==1: return screen,accept[0]
            if screen.find(args.nonce+".bin") or screen.find("131071"):
                accept=[(x,y) for x,y,width in file_buttons(screen.image) if 115<=width<=150]
                if len(accept)==1:
                    return screen,accept[0]
            if not captured and (screen.find("对方请求发送文件") or screen.find("接收请求")):
                screen.save(sender+"-pending")
                captured=True
            gui.moveTo(625,875)
            gui.scroll(-6)
            time.sleep(.6)
        screen.save(sender+"-offer-timeout")
        raise RuntimeError("offer not visible")
    def select_path(path, label):
        for _ in range(30):
            time.sleep(1)
            active=subprocess.run(["xdotool","getactivewindow","getwindowname"],capture_output=True,text=True).stdout.strip()
            if "文件" in active or "Open" in active or "Save" in active:
                break
        Screen().save(label+"-dialog")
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
    for sender in "b":
        data=hashlib.shake_256((sender+args.nonce).encode()).digest(131071)
        digest=hashlib.sha256(data).hexdigest()
        file=Path.home()/("zz-test-"+sender+"-"+args.nonce+".bin")
        require(not file.exists(),"destination collision")
        if args.role==sender:
            file.write_bytes(data)
            print("Sending",sender,len(data),digest,flush=True)
            rounds = 2 if os.getenv("NAV_PROFILE") else 1
            for attempt in range(rounds):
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
                if attempt+1 < rounds:
                    screen=wait("本地文件传输已停止",120,True)
                    screen.save("a-declined")
                    print("Desktop observed rejected transfer",flush=True)
                    time.sleep(3)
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


def scenario(exe, account, profile):
    def launch():
        if PLATFORM!="linux":
            return subprocess.Popen([str(exe)], stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        return subprocess.Popen(["bash","-ec",'echo $$ | sudo tee /sys/fs/cgroup/jiji-test/cgroup.procs >/dev/null; exec "$1"', "launch", exe], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    global stage
    proc = launch()
    try:
        stage = "login"
        time.sleep(4)
        require(proc.poll() is None, "startup")
        if PLATFORM == "macos":
            subprocess.run(["open", str(exe.parents[2])], check=True)
        if PLATFORM == "windows":
            from pywinauto import Desktop
            window = Desktop(backend="win32").window(process=proc.pid, title_re=".*吉吉.*")
            window.maximize()
            window.set_focus()
        wait(LOGIN).save("01-open")
        if PLATFORM == "windows":
            windows_authenticate(account)
        elif PLATFORM=="macos":
            mac_authenticate(account)
            subprocess.run(["open",str(exe.parents[2])],check=True)
            time.sleep(3)
            import ApplicationServices as ax
            status,app=ax.AXUIElementCopyAttributeValue(ax.AXUIElementCreateSystemWide(),"AXFocusedApplication",None)
            require(status==0 and ax.AXUIElementGetPid(app,None)[1]==proc.pid,"client focus")
        else:
            with sync_playwright() as pw:
                authenticate(pw, profile, account)
        stage = "workspace"
        print("Checking native session after browser login", flush=True)
        if os.getenv("NEGATIVE_ONLY")=="yes":
            require(account["email"]=="qa-jiji-real-1228n-b@qa.maplayer.top","wrong fixture")
            screen=wait("退出登录",80)
            time.sleep(6)
            screen=Screen()
            screen.save("02-unverified")
            require(screen.find("进入此工作区") or screen.find("连接团队会话"),"workspace not ready")
            require(not any(screen.find(x) for x in ["待接受邀请","接受邀请并进入","1228n-a"]),"unexpected invitation")
            print("No invitation control visible",flush=True)
            return
        if os.getenv("INVITE_ONLY")=="yes":
            require(account["email"]=="qa-jiji-real-1228i-b@qa.maplayer.top","wrong fixture")
            target="吉吉客户端合成测试a"
            screen=wait("退出登录",80)
            screen.save("02-first-login")
            require(screen.find(target) and screen.find("待接受邀请"),"invitation missing")
            screen.click("接受邀请并进入",target)
            print("Explicit native invitation action for workspace A",flush=True)
            screen=wait("连接团队会话",90)
            check_workspace(screen)
            screen.save("03-accepted")
            print("Verified member in invited workspace A",flush=True)
            return
        if os.environ.get("LOGIN_PROBE") == "1":
            screen = wait("选择工作区", 60)
            require(screen.find("退出登录") or screen.find("身份已验证") or screen.find("进入此工作区"), "signed-in state")
            screen.save("02-signed-in")
            return
        deadline = time.monotonic() + 80
        target = "吉吉客户端合成测试a"
        while time.monotonic() < deadline:
            time.sleep(1)
            screen = Screen()
            if screen.find("进入此工作区") and screen.find(target):
                screen.save("02-choose")
                if args.role=="b" and os.getenv("MEETING_PAIR")=="yes":
                    buttons=list(screen.matches("进入此工作区"))
                    admins=list(screen.matches("管理员"))
                    users=list(screen.matches("成员"))
                    print("Row geometry",buttons,admins,users,screen.find(target),flush=True)
                    targets=[pt for pt in buttons if any(abs(pt[1]-y)<22 for x,y in users) and not any(abs(pt[1]-y)<22 for x,y in admins)]
                    if len(targets)!=1 and len(buttons)==2 and admins:
                        targets=[pt for pt in buttons if not any(abs(pt[1]-y)<22 for x,y in admins)]
                    if len(targets)==1: gui.click(*targets[0])
                    elif len(buttons)==2:
                        gui.click(*max(buttons,key=lambda pt:abs(pt[1]-screen.find(target)[1])))
                    else: screen.click("进入此工作区",target)
                else: screen.click("进入此工作区",target)
                time.sleep(4)
                break
            if screen.find("连接团队会话"):
                if screen.find(target):
                    break
                screen.click("吉吉客户端合成测试b")
        else:
            screen.save("02-workspace-diagnostic")
            raise RuntimeError("No test workspace")
        if os.getenv("ONLY_LOGOUT")=="1":
            for _ in range(20):
                time.sleep(1)
                screen=Screen()
                if rail_positions(screen) and screen.find("团队会话"):
                    break
            else:
                raise RuntimeError("workspace shell not available")
        else:
            screen = wait("连接团队会话")
            if screen.find("关闭账号面板"):
                screen.click("关闭账号面板")
            screen = wait("连接团队会话")
            if os.getenv("MEETING_PAIR")=="yes":
                print("Workspace OCR flags",bool(screen.find(target)),bool(screen.find("吉吉客户端合成测试b")),flush=True)
                # Check the exact destination emitted by the native client before browser navigation.
            else:
                check_workspace(screen)
        screen.save("03-workspace")
        print("Selected synthetic workspace", flush=True)
        if os.getenv("MEETING_PAIR")=="yes":
            import pathlib
            rail=rail_positions(screen)
            require("会议" in rail,"meeting tab")
            gui.click(*rail["会议"])
            screen=wait("打开工作区会议",40)
            screen.save("04-meeting-entry")
            screen.click("打开工作区会议")
            stage="conference-handoff"
            expected="https://l.maplayer.top/w/jiji-real-1229m-a/meeting"
            if PLATFORM=="linux":
                link=pathlib.Path.home()/"meeting-url"
                for _ in range(20):
                    if link.exists(): break
                    time.sleep(.5)
                url=link.read_text().strip()
            else:
                import meeting_audio
                url=meeting_audio.browser_link(expected)
            require(url==expected,"workspace meeting route")
            print("Verified system browser handoff for selected workspace",args.role,flush=True)
            stage="conference"
            import meeting_audio
            meeting_audio.run(args,url,qa_session if PLATFORM=="linux" else None,account)
            return
        if os.getenv("ONLY_LOGOUT")=="1":
            rail=rail_positions(screen)
        else:
            for turn in range(2):
                prefix="auto-" if turn else ""
                if turn:
                    stage="exchange"
                    if args.role=="a":
                        print("Interrupt only client traffic",time.time(),flush=True)
                        if PLATFORM=="windows":
                            import psutil
                            program=Path(psutil.Process(proc.pid).exe())
                            require(program.is_absolute() and program.samefile(exe), "unexpected client binary")
                            subprocess.run(["netsh.exe","advfirewall","firewall","add","rule","name=JijiQaOffline",
                                            "dir=out","action=block","program="+str(program),"enable=yes","profile=any"],check=True)
                            rule=subprocess.run(["powershell","-NoProfile","-Command", """$ErrorActionPreference='Stop'
if (!(Get-NetFirewallProfile | Where-Object Enabled)) {throw 'firewall unavailable'}
$rule=Get-NetFirewallRule -DisplayName JijiQaOffline -PolicyStore ActiveStore
if ($rule.Action -ne 'Block' -or $rule.Enabled -ne 'True' -or $rule.Direction -ne 'Outbound') {throw 'client isolation mismatch'}
($rule | Get-NetFirewallApplicationFilter).Program"""],check=True,stdout=subprocess.PIPE,text=True)
                            require(Path(os.path.expandvars(rule.stdout.strip())).samefile(exe),"rule target mismatch")
                            print("Outbound client block active",flush=True)
                        else:
                            for tool in ["iptables","ip6tables"]:
                                subprocess.run(["sudo",tool,"-I","OUTPUT","-m","cgroup","--path","jiji-test","!","-o","lo","-j","DROP"],check=True)
                        blocked=time.monotonic()
                    else:
                        time.sleep(9)
                else:
                    stage="invite"
                    if os.getenv("USE_RELAY")=="1":
                        if screen.find("使用会议中继"):
                            screen.click("使用会议中继")
                        else:
                            x,y=screen.find("连接团队会话")
                            end=screen.find("断开会话")
                            require(end and end[0]>x+175 and abs(end[1]-y)<18,"relay control")
                            gui.click((x+end[0])//2,y)
                    else:
                        screen.click("连接团队会话")
                    time.sleep(3)
                    Screen().save(prefix+"03-session")
                    if args.role == "a" and not os.getenv("ANDROID_INVITES"):
                        # Exactly two members on this Test Kit fixture. Only the other member
                        # has an enabled yellow invitation action. Never click an ambiguous one.
                        for _ in range(10):
                            screen = Screen()
                            buttons=list(screen.action_buttons())
                            if len(buttons)==1 and buttons[0][0]>gui.size().width*.65 and (screen.find("合成验证b") or screen.find("邀请此成员") or screen.find("发起会话")):
                                break
                            time.sleep(1)
                        else:
                            raise RuntimeError("no unique invitation action")
                        screen.save(prefix+"03-members")
                        gui.click(*buttons[0])
                    else:
                        screen = wait("查看邀请详情", 900 if os.getenv("ANDROID_INVITES") else 360, True)
                        screen.save(prefix+"03-invite")
                        screen.click("查看邀请详情")
                        screen = wait("接受已选邀请", scroll=True)
                        if os.getenv("ANDROID_INVITES"):
                            screen.save("03-verify-invite")
                            require(screen.find("合成验证b") or screen.find("b@qa.maplayer.top") or screen.find("合成验焉b") or screen.find("合成测试b") or screen.find("1229v-b"), "unexpected sender")
                        else:
                            require(screen.find("合成验证a") or screen.find("a@qa.maplayer.top") or screen.find("合成测试a") or screen.find("1228r-a") or screen.find("a@qa.maplayer.top"), "unexpected invitation")
                        screen.click("接受已选邀请")
                stage = "exchange"
                if os.getenv("COMPAT_PAIR")=="yes":
                    screen=wait("请升级",100,True)
                    screen.save("04-upgrade")
                    print("Visible upgrade prompt",args.role,flush=True)
                    time.sleep(18)
                    return
                outgoing = (("62" if turn else "32") if args.role=="a" else ("74" if turn else "84")) + args.nonce
                incoming = (("74" if turn else "84") if args.role=="a" else ("62" if turn else "32")) + args.nonce

                screen = wait(COMPOSE, 120, True)
                screen.save(prefix+"03-compose")
                screen.click(COMPOSE)
                gui.write(outgoing, interval=.07)
                deadline=time.monotonic()+90
                while time.monotonic()<deadline:
                    time.sleep(1)
                    draft=Screen()
                    sends=[hit for hit in draft.action_buttons(send=True) if 0<hit[1]-screen.find(COMPOSE)[1]<150]
                    if len(sends)==1:
                        break
                else:
                    raise RuntimeError("send not enabled")
                draft.save(prefix+"03-draft")
                gui.click(*sends[0])
                if turn and args.role=="a":
                    time.sleep(max(1,36-(time.monotonic()-blocked)))
                    Screen().save("auto-queued")
                    if PLATFORM=="windows":
                        subprocess.run(["powershell","-NoProfile","-Command","Remove-NetFirewallRule -DisplayName JijiQaOffline -ErrorAction Stop; if (Get-NetFirewallRule -DisplayName JijiQaOffline -ErrorAction SilentlyContinue) {throw 'client still offline'}"],check=True)
                    else:
                        subprocess.run(["sudo","iptables","-nvL","OUTPUT","--line-numbers"],check=True)
                        for tool in ["iptables","ip6tables"]:
                            subprocess.run(["sudo",tool,"-D","OUTPUT","-m","cgroup","--path","jiji-test","!","-o","lo","-j","DROP"],check=True)
                    print("Restored network",time.time(),flush=True)
                deadline=time.monotonic()+(210 if turn else 75)
                while time.monotonic()<deadline:
                    if turn:
                        gui.moveTo(720,460)
                        gui.scroll(-2)
                    time.sleep(.7)
                    screen=Screen()
                    screen.save(prefix+"04-observed")
                    received=screen.find(incoming)
                    sent=screen.find(outgoing)
                    empty=screen.find(COMPOSE)
                    if received and sent and empty and max(received[1],sent[1])<empty[1] and not screen.find("发送失败") and len(list(screen.matches(incoming)))==1:
                        screen.save(prefix+"04-exchange")
                        print("Observed both messages above empty composer",args.role,flush=True)
                        break
                else:
                    screen.save(prefix+"04-manual-review")
                    raise RuntimeError("exchange not verified")
                if os.getenv("ANDROID_INVITES") and os.getenv("FILE_PAIR")!="yes":
                    time.sleep(20)
                    Screen().save("05-stable")
                    return
                if os.getenv("FILE_PAIR")=="yes":
                    if os.getenv("ANDROID_INVITES"):
                        time.sleep(10)
                    transfer_pair()
                    return
                time.sleep(12)
                stable=Screen()
                stable.save(prefix+"05-stable")
                if turn:
                    require(len(list(stable.matches(incoming)))==1 and len(list(stable.matches(outgoing)))==1,"stable delivery")
                    print("After 12s: one incoming, one outgoing",args.role,flush=True)
            stage="reconnected"
            return
    except Exception:
        if stage in ("workspace", "invite", "exchange", "reconnect", "pages", "logout") and proc.poll() is None:
            try:
                Screen().save("00-" + stage + "-stopped")
            except Exception:
                pass
        raise
    finally:
        if proc.poll() is None:
            proc.terminate()
            proc.wait(timeout=10)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--role", choices=["a", "b"], required=True)
    parser.add_argument("--nonce", required=True)
    parser.add_argument("--sha256", required=True)
    parser.add_argument("--source", required=True, type=Path)
    parser.add_argument("--evidence", required=True, type=Path)
    args = parser.parse_args()
    args.evidence.mkdir(parents=True, exist_ok=False)
    stage = "setup"
    try:
        require(os.environ.get("JIJI_ISOLATED_RUNNER") == "1", "disposable desktop only")
        require(re.fullmatch("[23456789]{8}", args.nonce), "invalid test label")
        account = json.loads(Path(os.environ.pop("JIJI_FIXTURE_FILE")).read_text())
        require(re.fullmatch(r"qa-jiji-real-[a-z0-9-]{1,25}-" + args.role + r"@qa\.maplayer\.top",
                             account["email"]), "non-test account")
        profile = Path(os.environ["JIJI_TEST_PROFILE"])
        with tempfile.TemporaryDirectory(dir=Path.cwd() if PLATFORM=="windows" else None) as temp:
            exe = install(args.source, Path(temp), args.sha256)
            scenario(exe, {"email": account["email"], "password": account["pass"]}, profile)
        stage = "negative-ui" if os.getenv("NEGATIVE_ONLY")=="yes" else "signed-in-only" if os.environ.get("LOGIN_PROBE") == "1" else ("invitation-accepted" if os.getenv("INVITE_ONLY")=="yes" else "verified-"+next((k for k in ["COMPAT_PAIR","MEETING_PAIR","FILE_PAIR","ANDROID_INVITES"] if os.getenv(k) in ("yes","1")),"reconnect"))
    except Exception as exc:
        import traceback
        print("Stopped at", stage, type(exc).__name__, [f.lineno for f in traceback.extract_tb(exc.__traceback__) if f.filename == __file__], file=sys.stderr)
        sys.exit(1)
    finally:
        result = dict(platform=PLATFORM, role=args.role, nonce=args.nonce, sha256=args.sha256, stage=stage)
        result["screens"] = {p.stem: hashlib.sha256(p.read_bytes()).hexdigest()
                             for p in args.evidence.glob("*.png")}
        (args.evidence / "result.json").write_text(json.dumps(result))
