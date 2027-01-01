"""Optional loopback companion to meeting-close.integration.test.ts. Requires Python Playwright and Chrome."""
import importlib.util
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
from threading import Event, Thread
import time
from urllib.request import Request, urlopen
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright

root = Path(__file__).resolve().parents[1]
fixture = json.load(sys.stdin)
assert urlsplit(fixture["url"]).hostname == "127.0.0.1"
received, exited, committed = Event(), Event(), Event()


class Gate(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        assert self.path == "/rpc"
        body = self.rfile.read(int(self.headers["Content-Length"]))
        headers = {k: self.headers[k] for k in ("Authorization", "Surreal-NS", "Surreal-DB", "Content-Type", "Accept")}
        received.set()
        if not exited.wait(10):
            return
        # Force the browser connection to disappear before authentication or writes.
        time.sleep(0.4)
        self.connection.settimeout(0.05)
        try:
            if not self.connection.recv(1, socket.MSG_PEEK):
                return
        except TimeoutError:
            pass
        with urlopen(Request(fixture["url"], body, headers), timeout=3) as response:
            data = response.read()
        assert json.loads(data)["result"][0]["result"] is True
        self.send_response(200)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)
        committed.set()


def run(folder):
    http = ThreadingHTTPServer(("127.0.0.1", 0), Gate)
    Thread(target=http.serve_forever, daemon=True).start()
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    directory = Path(folder)
    for src, out, fmt in [("cloudflare/edge-proxy.ts", "edge.js", "esm"),
                          ("web/src/lib/meeting/exit-request.ts", "client.js", "iife")]:
        subprocess.run([root / "node_modules/.bin/esbuild", src, "--bundle", "--format=" + fmt,
                        "--outfile=" + str(directory / out), "--log-level=error",
                        *(["--global-name=Exit"] if fmt == "iife" else [])], cwd=root, check=True)
    (directory / "fixture.js").write_text('''import edge from "./edge.js";
export default {fetch(req, env, ctx) {
  if (new URL(req.url).pathname === "/") return new Response("<title>Test</title>",{headers:{"Content-Type":"text/html"}});
  return edge.fetch(req, { ORIGIN_BASE_URL:"http://127.0.0.1:%d", EDGE_PROXY_SECRET:"fixture",
    PUBLIC_MEETING_LIMIT:{limit:async()=>({success:true})}}, ctx);
}};''' % http.server_port)
    (directory / "local.capnp").write_text('''using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
 services = [(name="quit",worker=(modules=[
  (name="fixture.js",esModule=embed "fixture.js"),(name="edge.js",esModule=embed "edge.js")],
  compatibilityDate="2025-01-01")), (name="internet",network=(allow=["local"]))],
 sockets=[(name="http",address="127.0.0.1:%d",http=(),service="quit")]);''' % port)
    worker = subprocess.Popen([root / "node_modules/.bin/workerd", "serve", "local.capnp"], cwd=directory)
    exe = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" if sys.platform == "darwin" else "/usr/bin/google-chrome"
    spec = importlib.util.spec_from_file_location("quit_fixture", root / "scripts/verify-meeting-quit.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    try:
        with sync_playwright() as pw:
            chrome = subprocess.Popen([exe, "--user-data-dir=" + str(directory / "profile"), "--no-first-run",
                                       "--no-default-browser-check", "--remote-debugging-port=0",
                                       "--disable-background-mode", "about:blank"],
                                      stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            try:
                active = directory / "profile/DevToolsActivePort"
                for _ in range(120):
                    if active.exists() and active.stat().st_size:
                        break
                    time.sleep(0.1)
                browser = pw.chromium.connect_over_cdp("http://127.0.0.1:" + active.read_text().splitlines()[0])
                page, = browser.contexts[0].pages
                page.goto("http://127.0.0.1:%d/" % port)
                page.add_script_tag(content=(directory / "client.js").read_text())
                page.evaluate("""data => window.addEventListener('pagehide', () => {
                    void Exit.closeMeetingPage(data, data.page)
                })""", fixture)
                module.quit_chrome(chrome.pid, page)
                assert chrome.wait(timeout=8) == 0
                exited.set()
                assert received.wait(2), "edge did not reach upstream"
                assert committed.wait(5), "no database confirmation after browser exit"
                print("Chrome exited before database gate opened; close committed")
            finally:
                if chrome.poll() is None:
                    chrome.terminate()
                    chrome.wait(timeout=5)
    finally:
        worker.kill()
        worker.wait()
        http.shutdown()


with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as folder:
    run(folder)
