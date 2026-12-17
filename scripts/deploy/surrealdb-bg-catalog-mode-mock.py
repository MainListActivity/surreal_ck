#!/usr/bin/env python3
"""catalog-mode 接口 mock：模拟 v2batch 端点语义"""
import json, sys, threading
from http.server import BaseHTTPRequestHandler, HTTPServer

state = {"effective": True, "boot": True, "overridden": None, "sole_epoch_open": 3, "drained": False}
def behavior():
    try: return open("/tmp/cm-mock/behavior").read().strip()
    except Exception: return "normal"

class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def _auth(self):
        return "Authorization" in self.headers and "Cookie" not in self.headers
    def do_GET(self):
        if not self._auth():
            self.send_response(401); self.end_headers(); return
        body = json.dumps(state).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers(); self.wfile.write(body)
    def do_POST(self):
        if not self._auth():
            self.send_response(401); self.end_headers(); return
        req = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if behavior() == "conflict409" and req["sole"] is True:
            body = json.dumps({"error": "other live node", "retry_after_seconds": 27}).encode()
            self.send_response(409)
            self.send_header("Content-Type", "application/json")
            self.end_headers(); self.wfile.write(body); return
        if behavior() == "neverdrain":
            # 预算耗尽仍返回 200 但 drained=false —— 脚本必须识别这不是成功
            state["effective"] = False; state["overridden"] = False; state["drained"] = False; state["sole_epoch_open"] = 2
        else:
            state["effective"] = req["sole"]; state["overridden"] = req["sole"]
            if req["sole"] is False:
                state["sole_epoch_open"] = 0; state["drained"] = True
        body = json.dumps(state).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers(); self.wfile.write(body)
    do_DELETE = do_GET

port = int(sys.argv[1])
HTTPServer(("127.0.0.1", port), H).serve_forever()
