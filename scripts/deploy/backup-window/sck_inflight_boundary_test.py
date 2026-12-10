#!/usr/bin/env python3
"""在途写边界实证测试——生产同版本 fork（.4+sha.da48181e）+ TiKV 后端。

证据等级要求（用户复核 #692 后升级）：生产为 TiKV 后端 + .4 fork，
rocksdb/.1 的实证不能作为生产证据。本文件全部用例运行于：
- fork 二进制：生产 receipt digest 镜像提取（CI 从 .env.example 固定注释行取
  digest，与 compose 冒烟同源；缺失即失败——不允许回退旧版）
- TiKV 后端：单节点 PD+TiKV（测试自举进程，CI 下载 sha256 固定校验二进制）

实证问题：
1. HTTP/WS 写在客户端断开后服务端是否取消（tikv 后端）
2. query/transaction-timeout 是否真实终止超时写且不提交
3. TiKV 退化（SIGSTOP stall）场景下，断开的在途写是否在恢复后迟到提交——
   「已受理 COMMIT 是否有确定上界」的直接证据
4. 提交延迟量级测量（余量 15s 的覆盖依据）
"""

import base64
import json
import os
from pathlib import Path
import resource
import shutil
import signal
import socket
import subprocess
import tempfile
import time
import unittest
import urllib.request

# TiKV 启动自检要求 fd 上限 ≥ 123880（它把软上限提到硬上限后检查）。
# CI runner 硬上限 65536 且不可提权，须由 CI 用 sudo 单独运行本模块（root 可提硬上限）。
FD_REQUIREMENT = 123880
FD_TARGET = 524288


def ensure_fd_limit():
    soft, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
    if hard >= FD_REQUIREMENT:
        return
    if os.geteuid() == 0:
        resource.setrlimit(resource.RLIMIT_NOFILE, (FD_TARGET, FD_TARGET))
        return
    raise unittest.SkipTest(
        f"fd 硬上限 {hard} < {FD_REQUIREMENT} 且非 root——CI 经 sudo 入口运行本模块"
    )

FORK_BINARY = os.environ.get("SURREAL_FORK_BINARY") or shutil.which("surreal-prod")
PD_BINARY = os.environ.get("PD_BINARY") or shutil.which("pd-server")
TIKV_BINARY = os.environ.get("TIKV_BINARY") or shutil.which("tikv-server")
REQUIRED = all((FORK_BINARY, PD_BINARY, TIKV_BINARY))


def free_port():
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()
    return port


def basic_auth():
    return "Basic " + base64.b64encode(b"root:root").decode()


class TikvCluster:
    """单节点 PD+TiKV+生产版 fork，测试自举生命周期。"""

    def __init__(self, fork_args=()):
        ensure_fd_limit()
        self.dir = tempfile.TemporaryDirectory()
        root = Path(self.dir.name)
        self.pd_port = free_port()
        self.pd_peer = free_port()
        self.tikv_port = free_port()
        self.sql_port = free_port()
        self.procs = []
        self.logs = []
        self._start([
            PD_BINARY, "--name=pd1", f"--data-dir={root}/pd",
            f"--client-urls=http://127.0.0.1:{self.pd_port}",
            f"--peer-urls=http://127.0.0.1:{self.pd_peer}",
            f"--initial-cluster=pd1=http://127.0.0.1:{self.pd_peer}",
        ], "pd")
        self._wait_http(f"http://127.0.0.1:{self.pd_port}/pd/api/v1/health", 20)
        self._start([
            TIKV_BINARY, f"--pd-endpoints=127.0.0.1:{self.pd_port}",
            f"--addr=127.0.0.1:{self.tikv_port}",
            f"--advertise-addr=127.0.0.1:{self.tikv_port}",
            f"--data-dir={root}/tikv",
        ], "tikv")
        self._wait_store()  # store 未注册就启动 fork 会让首批写入失败（CI 抖动）
        self._start([
            FORK_BINARY, "start", "--user", "root", "--pass", "root",
            "--bind", f"127.0.0.1:{self.sql_port}", "--no-defaults", "--allow-all",
            *fork_args, f"tikv://127.0.0.1:{self.pd_port}",
        ], "surreal")
        self._wait_http(f"http://127.0.0.1:{self.sql_port}/health", 20)

    def _start(self, argv, name):
        log = open(Path(self.dir.name) / f"{name}.log", "w")
        self.logs.append(log)
        self.procs.append(subprocess.Popen(argv, stdout=log, stderr=subprocess.STDOUT))

    def _dump_logs(self):
        chunks = []
        for name in ("pd", "tikv", "surreal"):
            log = Path(self.dir.name) / f"{name}.log"
            if log.exists():
                try:
                    chunks.append(f"--- {name}.log tail ---\n" + log.read_text(errors="replace")[-1500:])
                except OSError:
                    pass
        return "\n".join(chunks)

    def _wait_store(self, deadline=60):
        end = time.time() + deadline
        url = f"http://127.0.0.1:{self.pd_port}/pd/api/v1/stores"
        while time.time() < end:
            try:
                with urllib.request.urlopen(url, timeout=2) as response:
                    data = json.loads(response.read())
                if data.get("count", 0) >= 1:
                    return
            except Exception:
                pass
            time.sleep(0.5)
        raise RuntimeError("tikv store 未在期限内注册 PD\n" + self._dump_logs())

    def _wait_http(self, url, deadline):
        end = time.time() + deadline
        while time.time() < end:
            try:
                with urllib.request.urlopen(url, timeout=1):
                    return
            except Exception:
                time.sleep(0.4)
        raise RuntimeError(f"not ready: {url}")

    def sql(self, query, timeout=30, db=True):
        headers = {"accept": "application/json", "Authorization": basic_auth()}
        if db:
            headers["surreal-ns"] = "ns"
            headers["surreal-db"] = "db"
        elif db == "ns":
            headers["surreal-ns"] = "ns"
        req = urllib.request.Request(
            f"http://127.0.0.1:{self.sql_port}/sql", data=query.encode(),
            headers=headers, method="POST")
        try:
            with urllib.request.urlopen(req, timeout=timeout) as response:
                return json.loads(response.read())
        except urllib.error.HTTPError as error:
            return {"http_error": error.code, "body": error.read().decode()[:200]}

    def rows(self, table="w"):
        result = self.sql(f"SELECT VALUE id FROM {table};")
        try:
            return result[0]["result"] or []
        except (KeyError, IndexError, TypeError):
            return []

    def count(self, table):
        result = self.sql(f"SELECT count() FROM {table} GROUP ALL;")
        try:
            return result[0]["result"][0]["count"]
        except (KeyError, IndexError, TypeError):
            return -1

    def fire_http_write(self, statement):
        payload = Path(self.dir.name) / "payload.sql"
        payload.write_text(statement)
        return subprocess.Popen(
            ["curl", "-s", "-X", "POST", "-u", "root:root",
             "-H", "accept: application/json", "-H", "surreal-ns: ns", "-H", "surreal-db: db",
             "--data-binary", f"@{payload}", "-o", "/dev/null",
             f"http://127.0.0.1:{self.sql_port}/sql"],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    def signal_tikv(self, sig):
        for proc in self.procs:
            if "tikv" in str(proc.args):
                pass
        # tikv 是本类第二个进程
        os.kill(self.procs[1].pid, sig)

    def stop(self):
        for proc in self.procs:
            proc.terminate()
        for proc in self.procs:
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
        for log in self.logs:
            log.close()
        self.dir.cleanup()


@unittest.skipUnless(REQUIRED, "需要 SURREAL_FORK_BINARY/PD_BINARY/TIKV_BINARY（CI 提供）")
class TikvInflightBoundaryTest(unittest.TestCase):
    """每个用例独立集群，互不污染；TiKV 后端 + 生产同版 fork。"""

    def start_cluster(self, fork_args=()):
        cluster = TikvCluster(fork_args)
        cluster.sql("DEFINE NAMESPACE ns;", db=False)
        cluster.sql("DEFINE DATABASE db;", db="ns")
        self.addCleanup(cluster.stop)
        return cluster

    def test_http_disconnect_cancels_write(self):
        cluster = self.start_cluster()
        proc = cluster.fire_http_write("CREATE w:http1 SET v = sleep(4s);")
        time.sleep(1)
        proc.kill()
        proc.wait()
        time.sleep(6)  # 写若不受断开影响将在 4s 时提交
        self.assertNotIn("w:http1", cluster.rows(),
                         "TiKV：HTTP 客户端断开后写仍提交——取消语义失效")

    def test_connected_control_commits(self):
        cluster = self.start_cluster()
        proc = cluster.fire_http_write("CREATE w:control SET v = sleep(1s);")
        proc.wait(timeout=10)
        self.assertIn("w:control", cluster.rows(), "对照写未提交——夹具本身有问题")

    def test_timeout_aborts_overlong_write_without_commit(self):
        cluster = self.start_cluster(("--query-timeout", "3s", "--transaction-timeout", "3s"))
        started = time.time()
        result = cluster.sql("CREATE w:slow SET v = sleep(6s);", timeout=12)
        elapsed = time.time() - started
        body = json.dumps(result)
        self.assertIn("timeout", body.lower(), f"超时写未被终止: {body[:200]}")
        self.assertLess(elapsed, 5, f"超时未在配置时间生效（{elapsed:.1f}s）")
        self.assertNotIn("w:slow", cluster.rows(), "被超时终止的写仍然提交")

    def test_settle_window_stable_after_timeout(self):
        """核心不变量：超时配置 T 时，写开始后的 T+余量窗口之外不再有新提交。"""
        cluster = self.start_cluster(("--query-timeout", "3s", "--transaction-timeout", "3s"))
        proc = cluster.fire_http_write("CREATE w:inflight SET v = sleep(8s);")
        time.sleep(1)
        proc.kill()
        proc.wait()
        time.sleep(3 + 2 - 1)  # 写开始起 T+余量
        snapshot1 = cluster.rows()
        time.sleep(4)
        snapshot2 = cluster.rows()
        self.assertEqual(snapshot1, snapshot2,
                         "沉降窗口之后仍有提交落地——不变量被破坏")
        self.assertNotIn("w:inflight", snapshot2)

    def test_ws_disconnect_cancels_write(self):
        cluster = self.start_cluster()
        script = Path(cluster.dir.name) / "wswrite.py"
        script.write_text(WS_CLIENT)
        proc = subprocess.Popen(["python3", str(script), str(cluster.sql_port)],
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        time.sleep(2.2)
        proc.kill()
        proc.wait()
        time.sleep(6)
        self.assertNotIn("w:ws1", cluster.rows(),
                         "TiKV：WS 客户端断开后写仍提交——取消语义失效")

    def test_tikv_stall_no_late_commit_after_disconnect(self):
        """退化场景（问题 3 直接证据）：TiKV stall 期间发起写→客户端断开→
        TiKV 恢复后，写不得迟到提交。这是「已受理 COMMIT 有确定上界」
        在退化路径上的实证。"""
        cluster = self.start_cluster(("--query-timeout", "3s", "--transaction-timeout", "3s"))
        cluster.signal_tikv(signal.SIGSTOP)
        try:
            proc = cluster.fire_http_write("INSERT INTO degraded [{x:1},{x:2},{x:3}];")
            time.sleep(2)
            proc.kill()
            proc.wait()
            time.sleep(6)  # stall 共 8s——远超 3s 超时
        finally:
            cluster.signal_tikv(signal.SIGCONT)
        time.sleep(6)  # 恢复后若在途事务未撤回，此处必提交
        count = cluster.count("degraded")
        self.assertIn(count, (-1, 0),
                      f"TiKV 恢复后迟到提交 {count} 行——已受理 COMMIT 无确定上界，"
                      "沉降设计失效，必须重新评估")

    def test_commit_latency_magnitude(self):
        """提交延迟量级：余量 15s 的覆盖依据。单节点健康 TiKV 上
        千行级批量提交须在秒级以内（宽限断言，值只作记录）。"""
        cluster = self.start_cluster()
        rows = ",".join("{x:%d,p:'%s'}" % (i, "z" * 100) for i in range(1000))
        started = time.time()
        result = cluster.sql(f"INSERT INTO bench [{rows}];", timeout=30)
        elapsed = time.time() - started
        status = result[0]["status"] if isinstance(result, list) else str(result)[:60]
        self.assertEqual(status, "OK", f"基准提交失败: {status}")
        self.assertLess(elapsed, 10, f"千行提交 {elapsed:.1f}s——超出量级预期，需重估余量")
        print(f"[commit-latency] 1000 rows: {elapsed:.2f}s")


WS_CLIENT = """
import base64, json, os, socket, struct, sys, time

port = int(sys.argv[1])
key = base64.b64encode(os.urandom(16)).decode()
sock = socket.create_connection(("127.0.0.1", port), timeout=5)
sock.sendall((f"GET /rpc HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n"
              f"Upgrade: websocket\r\nConnection: Upgrade\r\n"
              f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n").encode())
buf = b""
while b"\r\n\r\n" not in buf:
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
time.sleep(30)
"""


if __name__ == "__main__":
    unittest.main()
