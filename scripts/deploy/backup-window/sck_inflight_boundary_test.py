#!/usr/bin/env python3
"""在途写边界实证测试——生产同版本 fork（.5+sha.34b789f56a49）+ TiKV 后端。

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
import sys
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
        try:
            self._boot(root, fork_args)
        except BaseException:
            # 启动失败时 addCleanup 尚未注册：必须就地回收，否则 PD/TiKV/fork
            # 残留到后续用例抢 CPU（run 49201762329 的连锁风险）。
            self.stop()
            raise

    def _boot(self, root, fork_args):
        # 与 scripts/ci/tikv-drain-fixture.sh（#871）同一套就绪分级：
        # store Up → 初始 region leader → fork /health → 端到端写探针。
        # 单节点 PD 默认 3s lease 在 CI CPU 抢占下会自行退位切断 TSO，放大只降环境噪声。
        (root / "pd.toml").write_text("lease = 10\n")
        self._start([
            PD_BINARY, "--name=pd1", f"--data-dir={root}/pd", f"--config={root}/pd.toml",
            f"--client-urls=http://127.0.0.1:{self.pd_port}",
            f"--peer-urls=http://127.0.0.1:{self.pd_peer}",
            f"--initial-cluster=pd1=http://127.0.0.1:{self.pd_peer}",
        ], "pd")
        self._wait_http(f"http://127.0.0.1:{self.pd_port}/pd/api/v1/health", 30)
        self._start([
            TIKV_BINARY, f"--pd-endpoints=127.0.0.1:{self.pd_port}",
            f"--addr=127.0.0.1:{self.tikv_port}",
            f"--advertise-addr=127.0.0.1:{self.tikv_port}",
            f"--data-dir={root}/tikv",
        ], "tikv")
        self._wait_store()
        self._wait_region_leader()
        self._start([
            FORK_BINARY, "start", "--user", "root", "--pass", "root",
            "--bind", f"127.0.0.1:{self.sql_port}", "--no-defaults", "--allow-all",
            *fork_args, f"tikv://127.0.0.1:{self.pd_port}",
        ], "surreal")
        self._wait_http(f"http://127.0.0.1:{self.sql_port}/health", 60)
        self._write_probe()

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

    def _pd_json(self, path):
        url = f"http://127.0.0.1:{self.pd_port}/pd/api/v1/{path}"
        with urllib.request.urlopen(url, timeout=2) as response:
            return json.loads(response.read())

    def _wait_store(self, deadline=120):
        # count>=1 时 store 常仍是 Down（首个心跳未到）；必须等 state Up。
        end = time.time() + deadline
        while time.time() < end:
            try:
                stores = self._pd_json("stores").get("stores") or []
                if any((s.get("store") or {}).get("state_name") == "Up" for s in stores):
                    return
            except Exception:
                pass
            time.sleep(0.5)
        raise RuntimeError("tikv store 未在期限内注册 PD 或未进入 Up\n" + self._dump_logs())

    def _wait_region_leader(self, deadline=60):
        end = time.time() + deadline
        while time.time() < end:
            try:
                regions = self._pd_json("regions").get("regions") or []
                if regions and all((r.get("leader") or {}).get("id") for r in regions):
                    return
            except Exception:
                pass
            time.sleep(0.5)
        raise RuntimeError("tikv 初始 region 未在期限内选出 leader\n" + self._dump_logs())

    def _write_probe(self, attempts=15):
        # health 只证明 HTTP 起来；以真实写事务确认 TSO/region 可写。重试只在夹具启动，
        # 用例本体不加，避免掩盖产品问题。探针用独立 ns 且结束即删，不污染用例数据。
        query = ("DEFINE NAMESPACE IF NOT EXISTS fixture; USE NS fixture; "
                 "DEFINE DATABASE IF NOT EXISTS probe; USE DB probe; "
                 "BEGIN TRANSACTION; CREATE probe_boot:write CONTENT { at: time::now() }; "
                 "COMMIT TRANSACTION; REMOVE NAMESPACE fixture;").encode()
        headers = {"accept": "application/json", "Authorization": basic_auth()}
        last = None
        for _ in range(attempts):
            req = urllib.request.Request(f"http://127.0.0.1:{self.sql_port}/sql",
                                         data=query, headers=headers, method="POST")
            try:
                with urllib.request.urlopen(req, timeout=5) as response:
                    body = json.loads(response.read())
                if all(item.get("status") == "OK" for item in body):
                    return
                last = body
            except Exception as error:
                last = error
            time.sleep(2)
        raise RuntimeError(f"fork on TiKV 写探针在有限重试后仍失败: {last}\n" + self._dump_logs())

    def _wait_http(self, url, deadline):
        end = time.time() + deadline
        while time.time() < end:
            try:
                with urllib.request.urlopen(url, timeout=1):
                    return
            except Exception:
                time.sleep(0.4)
        raise RuntimeError(f"not ready: {url}\n" + self._dump_logs())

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
                proc.wait()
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
        client = WsWriteClient(cluster)
        client.await_write_started()  # 无此断言「断开无提交」是空证据（假绿）
        client.kill()
        time.sleep(6)  # 写若不受断开影响将在 5s 时提交
        self.assertNotIn("w:ws1", cluster.rows(),
                         "TiKV：WS 客户端断开后写仍提交——取消语义失效")

    def test_broken_ws_subprocess_fails_red(self):
        """meta 自检（dot 复核 #699 假绿回归）：故意坏掉的子进程必须让
        await_write_started 抛错——若该机制失效，WS 用例永远空证据放行。"""
        cluster = self.start_cluster()
        broken = "this is not valid python syntax!!!\n"
        client = WsWriteClient(cluster, script_text=broken)
        with self.assertRaises(AssertionError):
            client.await_write_started(deadline=5)
        client.proc.wait()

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

    def test_lease_lapse_invalidates_backup_real_fork(self):
        """真实 fork+TiKV 负例（dot 复核 #709 第一条）：quiesce lease 故意
        短于导出时长——lease 到期写恢复、canary 落地、备份被终止、
        归档作废、非零返回。fork 无 quiesce 原语时跳过（升级后自动激活）。
        本用例用真实时间——lease 计时是 fork 服务端行为，mock 不得。"""
        import contextlib
        import io
        from unittest import mock

        import sck_backup_window as bw
        from sck_backup_window_test import CADDY_SAMPLE

        cluster = self.start_cluster()
        endpoint = f"http://127.0.0.1:{cluster.sql_port}"
        # 能力探测：UNQUIESCE 幂等无操作——新 fork 必然成功；任何错误即旧版。
        probe = cluster.sql("ALTER SYSTEM UNQUIESCE;", db=False)
        ok = (isinstance(probe, list) and probe
              and isinstance(probe[0], dict) and probe[0].get("status") == "OK")
        if not ok:
            self.skipTest(f"fork 尚无 quiesce 原语（fork 升级后本测试激活）: {json.dumps(probe)[:120]}")

        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        creds = Path(tmp.name) / "creds.json"
        creds.write_text(json.dumps({"user": "root", "password": "root"}))
        state_dir = Path(tmp.name) / "state"
        flag = Path(tmp.name) / "fence.active"
        notify = Path(tmp.name) / "notify"
        script = Path(tmp.name) / "slow-backup.sh"
        receipt_json = json.dumps({"status": "ok", "mode": "backup", "object": "t.cms",
                                   "sha256": "a" * 64})
        # 导出 12 秒（sleep）远超 lease 3s——lease 必然在导出窗口内到期。
        script.write_text(
            "#!/bin/sh\n"
            "sleep 12\n"
            f"touch {notify}\n"
            f"echo '{receipt_json}'\n"
            "exit 0\n")
        script.chmod(0o755)
        quiesce = {"endpoint": endpoint, "credentials": creds, "timeout": 2, "lease": 3}
        patches = [
            mock.patch.object(bw, "CADDYFILE", Path(tmp.name) / "Caddyfile"),
            mock.patch.object(bw, "FLAG_FILE", flag),
            mock.patch.object(bw, "verify_connections", lambda *a, **k: None),
            mock.patch.object(bw, "caddy_runtime_fenced", lambda *a, **k: True),
            mock.patch.object(bw, "firewall"),
            mock.patch.object(bw, "command"),
        ]
        for patcher in patches:
            patcher.start()
            self.addCleanup(patcher.stop)
        bw.CADDYFILE.write_bytes(CADDY_SAMPLE)
        bw.command.return_value = mock.Mock(returncode=0, stdout="", stderr="")
        out = io.StringIO()
        started = time.time()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            rc = bw.run(state_dir, notify, ["/bin/sh", str(script)], quiesce=quiesce)
        elapsed = time.time() - started
        self.assertNotEqual(rc, 0, "lease 到期写恢复的归档不得判成功")
        receipt = json.loads(out.getvalue().strip().splitlines()[-1])
        self.assertIn("barrier_lapsed", receipt,
                      f"canary 未检出 lease 失效——探测路径失效: {json.dumps(receipt)[:200]}")
        self.assertTrue(any("作废" in p for p in receipt.get("invalidated", [])))
        self.assertFalse(notify.exists(), "备份应被终止在写完成标记之前")
        self.assertLess(elapsed, 11, "备份未被提前终止——失效后仍在继续导出")
        # 解除后写确实恢复（lease 语义的对照证据）
        cluster.sql("ALTER SYSTEM UNQUIESCE;", db=False)
        cluster.sql("CREATE w:after_lease SET v = 1;")
        self.assertIn("w:after_lease", cluster.rows(), "lease 解除后写未恢复——对照失败")

    def test_missing_completion_marker_fails_real_fork(self):
        """真实 fork+TiKV 负例（dot 复核 #709 第二条）：备份进程退出码 0
        但不写完成标记、不输出回执——即使屏障全程有效也必须失败。
        正例对照由 lease 负例的「标记缺失」断言与本用例共享完成标记机制。"""
        import contextlib
        import io
        from unittest import mock

        import sck_backup_window as bw
        from sck_backup_window_test import CADDY_SAMPLE

        cluster = self.start_cluster()
        endpoint = f"http://127.0.0.1:{cluster.sql_port}"
        probe = cluster.sql("ALTER SYSTEM UNQUIESCE;", db=False)
        ok = (isinstance(probe, list) and probe
              and isinstance(probe[0], dict) and probe[0].get("status") == "OK")
        if not ok:
            self.skipTest(f"fork 尚无 quiesce 原语: {json.dumps(probe)[:120]}")

        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        creds = Path(tmp.name) / "creds.json"
        creds.write_text(json.dumps({"user": "root", "password": "root"}))
        state_dir = Path(tmp.name) / "state"
        flag = Path(tmp.name) / "fence.active"
        notify = Path(tmp.name) / "notify"
        script = Path(tmp.name) / "silent-backup.sh"
        # 退出码 0 但不写标记、不输出回执——dot 复现的「假成功」形状。
        script.write_text("#!/bin/sh\nexit 0\n")
        script.chmod(0o755)
        quiesce = {"endpoint": endpoint, "credentials": creds, "timeout": 5, "lease": 30}
        patches = [
            mock.patch.object(bw, "CADDYFILE", Path(tmp.name) / "Caddyfile"),
            mock.patch.object(bw, "FLAG_FILE", flag),
            mock.patch.object(bw, "verify_connections", lambda *a, **k: None),
            mock.patch.object(bw, "caddy_runtime_fenced", lambda *a, **k: True),
            mock.patch.object(bw, "firewall"),
            mock.patch.object(bw, "command"),
        ]
        for patcher in patches:
            patcher.start()
            self.addCleanup(patcher.stop)
        bw.CADDYFILE.write_bytes(CADDY_SAMPLE)
        bw.command.return_value = mock.Mock(returncode=0, stdout="", stderr="")
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            rc = bw.run(state_dir, notify, ["/bin/sh", str(script)], quiesce=quiesce)
        self.assertNotEqual(rc, 0, "退出码 0 但缺完成标记+回执——不得判成功")
        receipt = json.loads(out.getvalue().strip().splitlines()[-1])
        problems = receipt.get("invalidated", [])
        self.assertTrue(any("标记缺失" in p for p in problems),
                        f"缺完成标记的问题未记录: {json.dumps(receipt)[:200]}")
        self.assertTrue(any("回执缺失" in p for p in problems),
                        f"缺回执的问题未记录: {json.dumps(receipt)[:200]}")
        self.assertNotIn("barrier_lapsed", receipt,
                         "屏障全程有效——本负例失败只能归因于成功条件合取")
        cluster.sql("ALTER SYSTEM UNQUIESCE;", db=False)

    def test_quiesced_backup_window_succeeds_real_fork(self):
        """真实 fork+TiKV 正例端到端：屏障激活的快速备份——导出窗口内
        写被拒、备份完成标记+有效回执齐备、解围栏、rc 0、写恢复。
        这是生产每晚的成功形状。"""
        import contextlib
        import io
        from unittest import mock

        import sck_backup_window as bw
        from sck_backup_window_test import CADDY_SAMPLE

        cluster = self.start_cluster()
        endpoint = f"http://127.0.0.1:{cluster.sql_port}"
        probe = cluster.sql("ALTER SYSTEM UNQUIESCE;", db=False)
        ok = (isinstance(probe, list) and probe
              and isinstance(probe[0], dict) and probe[0].get("status") == "OK")
        if not ok:
            self.skipTest(f"fork 尚无 quiesce 原语: {json.dumps(probe)[:120]}")

        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        creds = Path(tmp.name) / "creds.json"
        creds.write_text(json.dumps({"user": "root", "password": "root"}))
        state_dir = Path(tmp.name) / "state"
        flag = Path(tmp.name) / "fence.active"
        notify = Path(tmp.name) / "notify"
        script = Path(tmp.name) / "fast-backup.sh"
        receipt_json = json.dumps({"status": "ok", "mode": "backup", "object": "t.cms",
                                   "sha256": "b" * 64})
        # 生产形状：写标记后等父进程放行文件（放行握手），放行才产出
        # 上传动作与回执——正例证明核验通过时链路走通。
        approval = Path(str(notify) + ".approved")
        script.write_text(
            "#!/bin/sh\n"
            f"touch {notify}\n"
            "n=0\n"
            f"while [ ! -f {approval} ] && [ $n -lt 60 ]; do sleep 0.5; n=$((n+1)); done\n"
            f"[ -f {approval} ] || exit 9\n"
            f"echo '{receipt_json}'\n"
            "exit 0\n")
        script.chmod(0o755)
        quiesce = {"endpoint": endpoint, "credentials": creds, "timeout": 10, "lease": 60}
        patches = [
            mock.patch.object(bw, "CADDYFILE", Path(tmp.name) / "Caddyfile"),
            mock.patch.object(bw, "FLAG_FILE", flag),
            mock.patch.object(bw, "verify_connections", lambda *a, **k: None),
            mock.patch.object(bw, "caddy_runtime_fenced", lambda *a, **k: True),
            mock.patch.object(bw, "firewall"),
            mock.patch.object(bw, "command"),
        ]
        for patcher in patches:
            patcher.start()
            self.addCleanup(patcher.stop)
        bw.CADDYFILE.write_bytes(CADDY_SAMPLE)
        bw.command.return_value = mock.Mock(returncode=0, stdout="", stderr="")
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            rc = bw.run(state_dir, notify, ["/bin/sh", str(script)], quiesce=quiesce)
        self.assertEqual(rc, 0, f"正例必须成功: {out.getvalue()[-300:]}")
        receipt = json.loads(out.getvalue().strip().splitlines()[-1])
        self.assertNotIn("invalidated", receipt, f"正例不得有作废记录: {receipt}")
        self.assertNotIn("barrier_lapsed", receipt)
        self.assertEqual(receipt.get("backup_rc"), 0)
        self.assertTrue(receipt.get("unfence_ok"))
        self.assertEqual(receipt.get("archive_object"), "t.cms")
        # epoch 双端核验：开始与结束令牌都在且相等——真实 fork 的令牌语义实证
        self.assertIsInstance(receipt.get("quiesce_token_start"), int,
                              f"激活未捕获 epoch 令牌: {receipt}")
        self.assertEqual(receipt.get("quiesce_token_start"), receipt.get("quiesce_token_end"),
                         f"epoch 不连续: {receipt}")
        # 父进程显式放行——回执含放行时间戳，子进程在放行后才完成
        self.assertIsInstance(receipt.get("approved"), (int, float),
                              f"回执缺父进程放行时间戳: {receipt}")
        self.assertGreaterEqual(receipt["approved"], receipt["export_done"],
                                "放行不得早于导出完成")
        # 窗口结束后写确实恢复（lease 60s 未到——是 UNQUIESCE 解除的）
        cluster.sql("CREATE w:after_positive SET v = 1;")
        self.assertIn("w:after_positive", cluster.rows(), "解围栏后写未恢复")

    def test_token_discontinuity_invalidates_real_fork(self):
        """真实 fork+TiKV 负例（dot 复核 #718 epoch 条款的端到端证据）：
        导出窗口内屏障被解除并即刻重新激活——canary 抽测大概率落不进
        毫秒级间隙、持续被拒，但 epoch 必换（每次激活单调递增），
        结束端核验令牌不等——归档作废、非零返回。这正是抽测写入
        抓不到、只有令牌连续性抓得到的失效形状。"""
        import contextlib
        import io
        import threading
        from unittest import mock

        import sck_backup_window as bw
        from sck_backup_window_test import CADDY_SAMPLE

        cluster = self.start_cluster()
        endpoint = f"http://127.0.0.1:{cluster.sql_port}"
        probe = cluster.sql("ALTER SYSTEM UNQUIESCE;", db=False)
        ok = (isinstance(probe, list) and probe
              and isinstance(probe[0], dict) and probe[0].get("status") == "OK")
        if not ok:
            self.skipTest(f"fork 尚无 quiesce 原语: {json.dumps(probe)[:120]}")

        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        creds = Path(tmp.name) / "creds.json"
        creds.write_text(json.dumps({"user": "root", "password": "root"}))
        state_dir = Path(tmp.name) / "state"
        flag = Path(tmp.name) / "fence.active"
        notify = Path(tmp.name) / "notify"
        script = Path(tmp.name) / "slow-backup.sh"
        receipt_json = json.dumps({"status": "ok", "mode": "backup", "object": "t.cms",
                                   "sha256": "c" * 64})
        approval = Path(str(notify) + ".approved")
        script.write_text(
            "#!/bin/sh\n"
            "sleep 6\n"
            f"touch {notify}\n"
            # 生产形状：等放行。核验不通过时父进程不放行并终止本进程组——
            # 回执与上传动作永远不发生。
            "n=0\n"
            f"while [ ! -f {approval} ] && [ $n -lt 60 ]; do sleep 0.5; n=$((n+1)); done\n"
            f"[ -f {approval} ] || exit 9\n"
            f"echo '{receipt_json}'\n"
            "exit 0\n")
        script.chmod(0o755)

        # 破坏者：2 秒后解除并立即重新激活屏障——一次调用内完成，间隙毫秒级。
        def saboteur():
            # 必须在 fence 激活完成之后开火（线程先于 run 启动，激活发生在
            # run 内前两秒）；落在导出中段、两次探测（2s cadence）之间——
            # 毫秒级解除+重激活间隙撞上探测的概率压到最低。
            time.sleep(3.5)
            cluster.sql("ALTER SYSTEM UNQUIESCE;", db=False)
            cluster.sql("ALTER SYSTEM QUIESCE WRITES TIMEOUT 10s LEASE 60s;", db=False)
        threading.Thread(target=saboteur, daemon=True).start()

        quiesce = {"endpoint": endpoint, "credentials": creds, "timeout": 10, "lease": 60}
        patches = [
            mock.patch.object(bw, "CADDYFILE", Path(tmp.name) / "Caddyfile"),
            mock.patch.object(bw, "FLAG_FILE", flag),
            mock.patch.object(bw, "verify_connections", lambda *a, **k: None),
            mock.patch.object(bw, "caddy_runtime_fenced", lambda *a, **k: True),
            mock.patch.object(bw, "firewall"),
            mock.patch.object(bw, "command"),
        ]
        for patcher in patches:
            patcher.start()
            self.addCleanup(patcher.stop)
        bw.CADDYFILE.write_bytes(CADDY_SAMPLE)
        bw.command.return_value = mock.Mock(returncode=0, stdout="", stderr="")
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            rc = bw.run(state_dir, notify, ["/bin/sh", str(script)], quiesce=quiesce)
        self.assertNotEqual(rc, 0, f"epoch 不连续的归档不得判成功: {out.getvalue()[-300:]}")
        receipt = json.loads(out.getvalue().strip().splitlines()[-1])
        self.assertTrue(any("epoch" in p for p in receipt.get("invalidated", [])),
                        f"作废原因必须含 epoch 不连续: {receipt}")
        self.assertNotEqual(receipt.get("quiesce_token_start"),
                            receipt.get("quiesce_token_end"),
                            f"开始与结束令牌应不同: {receipt}")
        # 放行门负例：epoch 不连续时放行文件绝不写入；子等放行中被终止，
        # stdout 无成功回执（巡检无可采信凭证）
        self.assertFalse(Path(str(notify) + ".approved").exists(),
                         "epoch 不连续时放行文件不得存在")
        self.assertNotIn("archive_object", receipt,
                         f"子等放行中被终止，不得产出可采信的成功回执: {receipt}")

    def test_running_db_timeouts_reads_live_process(self):
        """端到端：running_db_timeouts 必须从真实 /proc 读到本集群 fork 进程的
        生效超时（命令行形式）——不是磁盘文本、不是 fixture。"""
        import sck_backup_window as bw
        cluster = self.start_cluster(("--query-timeout", "3s", "--transaction-timeout", "4s"))
        timeouts = bw.running_db_timeouts()
        self.assertEqual(timeouts, {"QUERY": 3, "TRANSACTION": 4},
                         "未从运行进程读到实际生效超时——主机核验路径失效")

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


# 注意：必须是 raw 字符串——非 raw 时 \r\n 会成为真实换行写进子进程脚本，
# f-string 在物理行内被截断 = 语法错误，子进程握手前即退出，测试假绿
# （dot 复核 #699 复现确认）。meta 用例 test_broken_ws_subprocess_fails_red 防回归。
WS_CLIENT = r"""
import base64, json, os, socket, struct, sys, time

port = int(sys.argv[1])
ready_path = sys.argv[2]
key = base64.b64encode(os.urandom(16)).decode()
sock = socket.create_connection(("127.0.0.1", port), timeout=5)
sock.sendall((f"GET /rpc HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n"
              f"Upgrade: websocket\r\nConnection: Upgrade\r\n"
              f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n").encode())

buf = b""
while b"\r\n\r\n" not in buf:
    chunk = sock.recv(4096)
    if not chunk:
        raise SystemExit("握手 eof")
    buf += chunk
head, _, rest = buf.partition(b"\r\n\r\n")
status_line = head.split(b"\r\n", 1)[0]
if b"101" not in status_line:
    raise SystemExit("握手被拒: " + status_line.decode(errors="replace"))

def recv_exact(n):
    global rest
    while len(rest) < n:
        chunk = sock.recv(4096)
        if not chunk:
            raise SystemExit("帧读取 eof")
        rest += chunk
    data, rest = rest[:n], rest[n:]
    return data

def recv_frame():
    hdr = recv_exact(2)
    length = hdr[1] & 0x7F
    if length == 126:
        length = struct.unpack(">H", recv_exact(2))[0]
    elif length == 127:
        length = struct.unpack(">Q", recv_exact(8))[0]
    return recv_exact(length)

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

def rpc(rid, method, params):
    send(json.dumps({"id": rid, "method": method, "params": params}))
    body = recv_frame()
    if b'"error"' in body:
        raise SystemExit(f"{method} 被拒: {body[:120]!r}")

rpc(1, "signin", [{"user": "root", "pass": "root"}])
rpc(2, "use", ["ns", "db"])
send(json.dumps({"id": 3, "method": "query", "params": ["CREATE w:ws1 SET v = sleep(5s);"]}))
# 写已在服务端执行中——此刻起父测试可以断开连接
with open(ready_path, "w") as handle:
    handle.write("write-sent")
time.sleep(30)
"""


class WsWriteClient:
    """WS 写子进程句柄：握手+认证+发起写的完成证据是 ready 文件。

    断言责任在父测试：ready 文件出现才证明写真的在服务端执行中，
    否则「断开后无提交」是空证据（假绿）。"""

    def __init__(self, cluster, script_text=WS_CLIENT):
        script = Path(cluster.dir.name) / "wswrite.py"
        script.write_text(script_text)
        self.ready = Path(cluster.dir.name) / "ws-ready"
        self.proc = subprocess.Popen(
            [sys.executable, str(script), str(cluster.sql_port), str(self.ready)],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE)

    def await_write_started(self, deadline=8):
        end = time.time() + deadline
        while time.time() < end:
            if self.ready.exists():
                return
            rc = self.proc.poll()
            if rc is not None:
                stderr = self.proc.stderr.read().decode(errors="replace")[-300:]
                raise AssertionError(
                    f"WS 子进程在发起写之前退出 rc={rc}——客户端失效，测试无意义: {stderr}")
            time.sleep(0.1)
        self.proc.kill()
        stderr = self.proc.stderr.read().decode(errors="replace")[-300:]
        raise AssertionError(f"WS 子进程未在 {deadline}s 内完成握手+发起写: {stderr}")

    def kill(self):
        self.proc.kill()
        self.proc.wait()


if __name__ == "__main__":
    unittest.main()
