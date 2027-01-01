"""Run with Python Playwright, Node >=22.13 and installed Chrome. No login or production traffic."""
import json
import os
import subprocess
import sys
import tempfile
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread

from playwright.sync_api import sync_playwright

events: list[str] = []


class Receiver(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        self.send_response(200)
        self.send_header("Content-Type", "text/html")
        self.end_headers()
        self.wfile.write(b"<!doctype html><title>Meeting quit test</title>")

    def do_OPTIONS(self):
        events.append("preflight")
        time.sleep(0.12)
        self.send_response(200)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Max-Age", "86400")
        self.send_header("Access-Control-Allow-Methods", "POST")
        self.send_header("Access-Control-Allow-Headers", "authorization,content-type,surreal-db,surreal-ns")
        self.end_headers()

    def do_POST(self):
        assert self.path == "/rpc"
        obj = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        data = obj["params"][1]["input"]
        assert data["page"] == "page-1" and data["join_id"] == "join-1"
        events.append(data["action"])
        self.send_response(200)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        try:
            self.wfile.write(b'{"result":[{"status":"OK","result":true}]}')
        except OSError:
            pass  # Chrome may already have exited after delivering the request.


def serve():
    server = ThreadingHTTPServer(("127.0.0.1", 0), Receiver)
    Thread(target=server.serve_forever, daemon=True).start()
    return "http://127.0.0.1:" + str(server.server_port)


def quit_chrome(pid, page):
    if sys.platform == "darwin":
        # Ask only this temporary app instance to quit via the system Quit event.
        subprocess.run(["osascript", "-l", "JavaScript", "-e",
                        f'ObjC.import("AppKit"); $.NSRunningApplication.runningApplicationWithProcessIdentifier({pid}).terminate'],
                       check=True)
    elif sys.platform == "win32":
        # WM_CLOSE on the sole window, as with the title bar close button.
        subprocess.run(["powershell", "-NoProfile", "-Command",
                        f"if (-not (Get-Process -Id {pid}).CloseMainWindow()) {{ exit 1 }}"], check=True)
    else:
        page.close()


def main():
    source = Path(__file__).resolve().parents[1] / "web/src/lib/meeting/exit-request.ts"
    js = subprocess.check_output(["node", "-e",
        "process.stdout.write(require('node:module').stripTypeScriptTypes(require('node:fs').readFileSync(process.argv[1],'utf8')))",
        str(source)], encoding="utf-8")
    origin, endpoint = serve(), serve()
    exe = {"darwin": "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
           "win32": os.path.join(os.getenv("ProgramFiles", ""), "Google/Chrome/Application/chrome.exe")
           }.get(sys.platform, "/usr/bin/google-chrome")
    with sync_playwright() as pw, tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as profile:
        proc = subprocess.Popen([exe, "--user-data-dir=" + profile, "--no-first-run", "--no-default-browser-check",
                                 "--remote-debugging-port=0", "--disable-background-mode", "about:blank"],
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            port = Path(profile) / "DevToolsActivePort"
            for _ in range(150):
                if port.exists() and port.stat().st_size:
                    break
                time.sleep(0.1)
            browser = pw.chromium.connect_over_cdp("http://127.0.0.1:" + port.read_text().splitlines()[0])
            page, = browser.contexts[0].pages
            page.goto(origin)
            page.evaluate("""async ([js, endpoint]) => {
                const {releaseSeat} = await import(URL.createObjectURL(new Blob([js], {type:'text/javascript'})));
                const req = {endpoint, token:'fake', room:'test', join:'join-1', db:'test'};
                if (!await releaseSeat(req, 'page-1', 'bind')) throw Error('bind');
                window.addEventListener('pagehide', () => void releaseSeat(req, 'page-1', 'close'));
            }""", [js, endpoint])
            page.wait_for_timeout(500)
            quit_chrome(proc.pid, page)
            code = proc.wait(timeout=12)
            time.sleep(0.4)
            print(sys.platform, browser.version, "exit", code, events)
            assert code == 0 and events == ["preflight", "bind", "close"]
        finally:
            if proc.poll() is None:
                proc.terminate()
                proc.wait(timeout=10)


if __name__ == "__main__":
    main()
