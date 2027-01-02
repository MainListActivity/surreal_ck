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
import threading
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
        import plistlib
        with (app/"Contents/Info.plist").open("rb") as stream:
            info=plistlib.load(stream)
        require((info.get("CFBundleShortVersionString"),str(info.get("CFBundleVersion")))==(("0.1.5","8") if source.name=="old" else ("0.1.4","3")),"installed macOS version/build")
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
        def group_client_focus():
            if not globals().get("group",False):
                return None
            try:
                pid=subprocess.check_output(["xdotool","getactivewindow","getwindowpid"],text=True).strip()
                return int(pid)==globals().get("current_pid")
            except (ValueError,subprocess.CalledProcessError):
                return False
        before_focus=group_client_focus()
        self.capture_start_ns=time.monotonic_ns()
        if PLATFORM=="linux":
            from PIL import Image
            self.image=Image.open(io.BytesIO(subprocess.check_output(["import","-silent","-window","root","png:-"]))).convert("RGB")
        else:
            self.image = gui.screenshot()
        self.capture_end_ns=time.monotonic_ns()
        self.client_foreground=before_focus is True and group_client_focus() is True
        self.scale = gui.size().width / self.image.width
        buf = io.BytesIO()
        original=self.image.convert("RGB")
        if stage == "exchange":
            original=original.convert("L").point(lambda v:255 if v>204 else 0)
        original.resize((self.image.width*2, self.image.height*2)).save(buf, format="PNG")
        self.extra=[]
        self.scale /= 2
        self.chinese = self.recognize(buf,"6","chi_sim") if stage=="group" else {}
        self.lines = self.recognize(buf, "11")
        self.block = self.lines if PLATFORM=="macos" else self.recognize(buf, "6") if stage not in ("login", "open-system-browser") else {}

    @staticmethod
    def recognize(buf, mode, lang="chi_sim+eng"):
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
        result = subprocess.run(["tesseract", "stdin", "stdout", "-l", lang, "--psm", mode, "-c", "tessedit_create_tsv=1"],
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
        for table in (self.chinese, getattr(self, "block", {}), self.lines):
            hits = list(self.find_in(table, label))
            if hits:
                yield from hits
                return

        if stage in ("invite","workspace","pages","logout","exchange","group"):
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
            line = "".join(char for char, _ in chars).replace("吉吉客户端合成测试3","吉吉客户端合成验收a")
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
        if PLATFORM=="windows" and stage in ("workspace","invite","exchange","login","group","logout"):
            import ctypes
            win=ctypes.windll.user32.GetForegroundWindow()
            pid=ctypes.c_ulong()
            ctypes.windll.user32.GetWindowThreadProcessId(win,ctypes.byref(pid))
            if current_pid and pid.value==current_pid:
                if not any(self.find(k) for k in ("密码","localhost","127.0.0.1","https")):
                    rect=windows_client().rectangle()
                    shot=gui.screenshot()
                    if ctypes.windll.user32.GetForegroundWindow()==win:
                        shot.crop((max(0,rect.left),max(0,rect.top),min(shot.width,rect.right),min(shot.height,rect.bottom))).save(args.evidence/(name+".png"))
            return
        require(not self.find("密码") and not self.find("localhost") and not self.find("127.0.0.1"), "browser visible")
        if stage in ("workspace","invite","exchange","login","group") and PLATFORM=="linux":
            active=subprocess.check_output(["xdotool","getactivewindow","getwindowname"],text=True).strip()
            if "吉吉" in active or "Jiji" in active or "Surreal" in active:
                self.image.save(args.evidence / (name + ".png"))


def wait(label, seconds=65, scroll=False):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        group_peer_guard()
        time.sleep(.6)
        screen = Screen()
        if group and stage == "group":
            raise RuntimeError("unexpected legacy observer")
        if screen.find(label):
            return screen
        if scroll and screen.find("消息"):
            gui.scroll(-3, x=gui.size().width // 2, y=gui.size().height // 2)
    if stage in ("login", "workspace", "invite", "exchange", "pages", "logout"):
        screen.save("00-" + stage + "-diagnostic")
    raise RuntimeError("screen timeout")


def authenticate(pw, profile, account):
    global stage
    stage = "browser-start"
    if PLATFORM == "linux":
        import select
        from urllib.parse import parse_qs
        require(phase in ("new","restart","old","old_restart","reboot","group","seed"),"isolated browser phase")
        (Path.home()/"current-browser-profile").write_text(phase)
        browser_profile=Path(os.environ["JIJI_TEST_PROFILE"]+"-"+phase)
        require(not browser_profile.exists(),"fresh phase browser profile required")
        stage = "open-system-browser"
        deadline=time.monotonic()+45
        while time.monotonic()<deadline:
            group_peer_guard()
            active=subprocess.run(["xdotool","getactivewindow","getwindowpid"],
                text=True,capture_output=True)
            if active.returncode==0 and active.stdout.strip()==str(current_pid):
                print("PASS active client window",flush=True)
                break
            time.sleep(.25)
        else:
            raise TimeoutError("client focus before login")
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
        # A persistent context opens a foreground tab. Capture the app request first.
        context = pw.chromium.launch_persistent_context(
            str(browser_profile), channel="chrome",headless=False,locale="zh-CN",args=["--no-first-run"])
        browser = context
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
    browser.close()

from types import SimpleNamespace
import traceback
