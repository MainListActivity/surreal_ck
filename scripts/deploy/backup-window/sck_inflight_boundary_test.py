#!/usr/bin/env python3
"""在途写边界实证测试（真实 fork 二进制，CI 从固定 digest 镜像提取）。

背景（生产实证）：「连接清零」≠「服务端事务已结束」——客户端断开后在途写
可能继续提交。备份一致性依赖：围栏生效后 settle 窗口（超时+余量）之外
不会再有任何写提交。本文件用真实 fork 实证该不变量成立的前提：
1. HTTP /sql 与 WS 写在客户端断开后服务端取消（rocksdb 后端实测语义）
2. query/transaction-timeout 真实终止超时写且不提交
3. 沉降窗口后状态稳定——窗口后不再有新提交落地

二进制来源：环境变量 SURREAL_FORK_BINARY；CI 工作流从 .env.example 固定的
digest 镜像提取（与生产同版本）。缺失即 skip——本地开发不阻塞，CI 必跑。
"""

import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import tempfile
import time
import unittest
import urllib.request

FORK_BINARY = os.environ.get("SURREAL_FORK_BINARY") or shutil.which("surreal")


def free_port():
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()
    return port


def sql(port, query, timeout=10):
    request = urllib.request.Request(
        f"http://127.0.0.1:{port}/sql", data=query.encode(),
        headers={"accept": "application/json", "surreal-ns": "ns", "surreal-db": "db"},
        method="POST")
    password = "root:root"
    import base64
    request.add_header("Authorization", "Basic " + base64.b64encode(password.encode()).decode())
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return json.loads(response.read())
    except urllib.error.HTTPError as error:
        return {"http_error": error.code, "body": error.read().decode()[:200]}


class ForkInstance:
    def __init__(self, port, extra_args=()):
        self.dir = tempfile.TemporaryDirectory()
        self.port = port
        self.log = open(Path(self.dir.name) / "fork.log", "w")
        self.proc = subprocess.Popen(
            [FORK_BINARY, "start", "--user", "root", "--pass", "root",
             "--bind", f"127.0.0.1:{port}", *extra_args,
             f"rocksdb:{self.dir.name}/db"],
            stdout=self.log, stderr=subprocess.STDOUT)

    def wait_ready(self, deadline=15):
        end = time.time() + deadline
        while time.time() < end:
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{self.port}/health", timeout=1):
                    return
            except Exception:
                time.sleep(0.3)
        raise RuntimeError("fork not ready")

    def stop(self):
        self.proc.terminate()
        try:
            self.proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            self.proc.kill()
        self.log.close()
        self.dir.cleanup()


def seed(port):
    sql(port, "DEFINE NAMESPACE ns; DEFINE DATABASE db;")
    sql(port, "CREATE w:seed SET v=0; DELETE w;")


def rows_w(port):
    result = sql(port, "SELECT VALUE id FROM w;")
    try:
        return result[0]["result"]
    except (KeyError, IndexError, TypeError):
        return []


@unittest.skipUnless(FORK_BINARY, "SURREAL_FORK_BINARY 未提供（CI 从固定 digest 镜像提取）")
class InflightBoundaryTest(unittest.TestCase):
    """每个用例独立 fork 实例，互不污染。"""

    def start_fork(self, extra_args=()):
        port = free_port()
        fork = ForkInstance(port, extra_args)
        fork.wait_ready()
        seed(port)
        self.addCleanup(fork.stop)
        return port

    def fire_http_write(self, port, record, seconds):
        """后台 curl 发起慢写，返回 Popen。"""
        return subprocess.Popen(
            ["curl", "-s", "-X", "POST", "-u", "root:root",
             "-H", "accept: application/json", "-H", "surreal-ns: ns", "-H", "surreal-db: db",
             "--data", f"CREATE w:{record} SET v = sleep({seconds}s);",
             "-o", "/dev/null", f"http://127.0.0.1:{port}/sql"],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    def test_http_disconnect_cancels_write(self):
        port = self.start_fork()
        proc = self.fire_http_write(port, "http1", 4)
        time.sleep(1)
        proc.kill()  # SIGKILL：socket 立即断开
        proc.wait()
        time.sleep(5)  # 写若不受断开影响将在 4s 时提交
        self.assertNotIn("w:http1", rows_w(port),
                         "HTTP 客户端断开后写仍提交——取消语义失效")

    def test_http_connected_control_commits(self):
        port = self.start_fork()
        proc = self.fire_http_write(port, "control", 1)
        proc.wait(timeout=8)
        self.assertIn("w:control", rows_w(port), "对照写未提交——夹具本身有问题")

    def test_timeout_aborts_overlong_write_without_commit(self):
        port = self.start_fork(("--query-timeout", "3s", "--transaction-timeout", "3s"))
        result = sql(port, "CREATE w:slow SET v = sleep(6s);", timeout=10)
        body = json.dumps(result)
        self.assertIn("timeout", body.lower(), f"超时写未被终止: {body[:200]}")
        self.assertNotIn("w:slow", rows_w(port), "被超时终止的写仍然提交")

    def test_settle_window_stable_after_timeout(self):
        """核心不变量：超时配置为 T 时，写开始后的 T+余量窗口之外不再有新提交。
        模拟生产序列：写开始 → 客户端 1s 后断开 → 等到 T+余量 → 采样 → 再等 →
        状态不得变化。"""
        port = self.start_fork(("--query-timeout", "3s", "--transaction-timeout", "3s"))
        proc = self.fire_http_write(port, "inflight", 8)
        time.sleep(1)
        proc.kill()
        proc.wait()
        margin = 2
        time.sleep(3 + margin - 1)  # 写开始起 T+余量
        snapshot1 = rows_w(port)
        time.sleep(4)
        snapshot2 = rows_w(port)
        self.assertEqual(snapshot1, snapshot2,
                         "沉降窗口之后仍有提交落地——不变量被破坏")
        self.assertNotIn("w:inflight", snapshot2)

    def test_ws_disconnect_cancels_write(self):
        """WS 路径同等验证：最小帧实现握手+query，杀进程断连。"""
        port = self.start_fork()
        script = Path(tempfile.mkdtemp()) / "wswrite.py"
        script.write_text(WS_CLIENT)
        proc = subprocess.Popen(["python3", str(script), str(port)],
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        time.sleep(2.2)  # 握手+signin+use+写发出约 1.2s，写开始后再等 1s
        proc.kill()
        proc.wait()
        time.sleep(6)  # 写若不受断开影响将在 5s 时提交
        self.assertNotIn("w:ws1", rows_w(port),
                         "WS 客户端断开后写仍提交——取消语义失效")


WS_CLIENT = '''
import base64, json, os, socket, struct, sys, time

port = int(sys.argv[1])
key = base64.b64encode(os.urandom(16)).decode()
sock = socket.create_connection(("127.0.0.1", port), timeout=5)
sock.sendall((f"GET /rpc HTTP/1.1\\r\\nHost: 127.0.0.1:{port}\\r\\n"
              f"Upgrade: websocket\\r\\nConnection: Upgrade\\r\\n"
              f"Sec-WebSocket-Key: {key}\\r\\nSec-WebSocket-Version: 13\\r\\n\\r\\n").encode())
buf = b""
while b"\\r\\n\\r\\n" not in buf:
    buf += sock.recv(1024)

def send(payload):
    data = payload.encode()
    header = bytearray([0x81])
    mask = os.urandom(4)
    length = len(data)
    if length < 126:
        header.append(0x80 | length)
    elif length < 65536:
        header.append(0x80 | 126)
        header.extend(struct.pack(">H", length))
    else:
        header.append(0x80 | 127)
        header.extend(struct.pack(">Q", length))
    header.extend(mask)
    masked = bytes(b ^ mask[i % 4] for i, b in enumerate(data))
    sock.sendall(bytes(header) + masked)

send(json.dumps({"id": 1, "method": "signin", "params": {"user": "root", "pass": "root"}}))
time.sleep(0.4)
send(json.dumps({"id": 2, "method": "use", "params": {"ns": "ns", "db": "db"}}))
time.sleep(0.4)
send(json.dumps({"id": 3, "method": "query", "params": ["CREATE w:ws1 SET v = sleep(5s);"]}))
time.sleep(30)  # 等待被杀；若未被杀则连接保持
'''


if __name__ == "__main__":
    unittest.main()
