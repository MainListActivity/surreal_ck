#!/usr/bin/env python3
"""纯屏障备份编排器单元测试（Db 全注入，不依赖真实数据库）。"""

import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))
import sck_backup_quiesce as bq


def make_args(tmp, backup_command, **overrides):
    class Args:
        endpoint = "http://127.0.0.1:8000"
        quiesce_credentials = str(Path(tmp) / "creds.json")
        notify = str(Path(tmp) / "notify")
        quiesce_timeout = 30
        quiesce_lease = 300
        hard_cap = 20
        backup_timeout = 30
        ready_timeout = 30
    for key, value in overrides.items():
        setattr(Args, key, value)
    Args.backup_command = backup_command
    return Args


class FakeDb:
    """可编程替身：记录调用、按脚本应答。"""

    def __init__(self, script=None):
        self.script = script or {}
        self.quiesce_calls = []
        self.unquiesce_calls = 0
        self.probe_results = []

    def sql(self, text, ns=None, db=None, timeout=30):
        if "QUIESCE WRITES" in text and "UNQUIESCE" not in text:
            self.quiesce_calls.append(text)
            token = self.script.get("token", 12345)
            if self.script.get("arm_fails"):
                raise RuntimeError("writes already quiesced by another writer")
            return [{"status": "OK", "result": token}]
        if "UNQUIESCE" in text:
            self.unquiesce_calls += 1
            return [{"status": "OK", "result": None}]
        return [{"status": "OK", "result": {}}]


class OrchestratorTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.creds = Path(self.tmp) / "creds.json"
        self.creds.write_text(json.dumps({"user": "root", "password": "x"}))
        os.chmod(self.creds, 0o600)

    def run_orchestrator(self, fake, args):
        with mock.patch.object(bq, "Db", return_value=fake), \
             mock.patch.object(bq, "load_credentials", return_value=("root", "x")), \
             mock.patch.object(bq, "ensure_canary_store", lambda db: None), \
             mock.patch.object(bq, "probe_write", return_value="refused"):
            with self.assertRaises(SystemExit) as ctx:
                bq.cmd_run(args)
        return ctx.exception.code

    def test_happy_path_writes_approval(self):
        # 备份命令：立即写 notify，等 approved 后成功退出
        script = Path(self.tmp) / "backup.sh"
        script.write_text(
            f"#!/bin/bash\ntouch {self.tmp}/notify.ready\n"
            f"for i in $(seq 1 30); do [ -f {self.tmp}/notify.armed ] && break; sleep 0.2; done\n"
            f"touch {self.tmp}/notify\n"
            f"for i in $(seq 1 20); do [ -f {self.tmp}/notify.approved ] && exit 0; sleep 0.2; done\nexit 3\n")
        script.chmod(0o755)
        fake = FakeDb()
        code = self.run_orchestrator(fake, make_args(self.tmp, ["/bin/bash", str(script)]))
        self.assertEqual(code, 0)
        self.assertTrue((Path(self.tmp) / "notify.approved").exists())
        self.assertEqual(fake.unquiesce_calls, 1)
        # 两次 arm：首次 + 首尾核验重发
        self.assertEqual(len(fake.quiesce_calls), 2)

    def test_arm_failure_no_backup(self):
        fake = FakeDb(script={"arm_fails": True})
        code = self.run_orchestrator(fake, make_args(self.tmp, ["/bin/true"]))
        self.assertEqual(code, 2)

    def test_token_mismatch_no_approval(self):
        script = Path(self.tmp) / "backup.sh"
        script.write_text(f"#!/bin/bash\ntouch {self.tmp}/notify.ready\n"
            f"for i in $(seq 1 30); do [ -f {self.tmp}/notify.armed ] && break; sleep 0.2; done\n"
            f"touch {self.tmp}/notify\nsleep 5\n")
        script.chmod(0o755)
        fake = FakeDb()
        # 第二次 arm 返回不同令牌（lease 失效/第二写入者）
        original_sql = fake.sql
        calls = [0]
        def varying_sql(text, ns=None, db=None, timeout=30):
            if "QUIESCE WRITES" in text and "UNQUIESCE" not in text:
                calls[0] += 1
                if calls[0] > 1:
                    return [{"status": "OK", "result": 99999}]
            return original_sql(text, ns=ns, db=db, timeout=timeout)
        fake.sql = varying_sql
        code = self.run_orchestrator(fake, make_args(self.tmp, ["/bin/bash", str(script)]))
        self.assertEqual(code, 4)
        self.assertFalse((Path(self.tmp) / "notify.approved").exists())
        # 屏障仍必须被解除
        self.assertEqual(fake.unquiesce_calls, 1)

    def test_canary_landed_no_approval(self):
        script = Path(self.tmp) / "backup.sh"
        script.write_text(f"#!/bin/bash\ntouch {self.tmp}/notify.ready\n"
            f"for i in $(seq 1 30); do [ -f {self.tmp}/notify.armed ] && break; sleep 0.2; done\n"
            f"touch {self.tmp}/notify\nsleep 5\n")
        script.chmod(0o755)
        fake = FakeDb()
        with mock.patch.object(bq, "Db", return_value=fake), \
             mock.patch.object(bq, "load_credentials", return_value=("root", "x")), \
             mock.patch.object(bq, "ensure_canary_store", lambda db: None), \
             mock.patch.object(bq, "probe_write", return_value="landed"):
            with self.assertRaises(SystemExit) as ctx:
                bq.cmd_run(make_args(self.tmp, ["/bin/bash", str(script)]))
        self.assertEqual(ctx.exception.code, 4)
        self.assertFalse((Path(self.tmp) / "notify.approved").exists())

    def test_hard_cap_releases_and_kills(self):
        # 备份写 ready 后永远不写 notify → 硬上限触发：解除屏障+杀进程+exit 3
        script = Path(self.tmp) / "backup.sh"
        script.write_text(f"#!/bin/bash\ntouch {self.tmp}/notify.ready\nsleep 60\n")
        script.chmod(0o755)
        fake = FakeDb()
        code = self.run_orchestrator(
            fake, make_args(self.tmp, ["/bin/bash", str(script)], hard_cap=1))
        self.assertEqual(code, 3)
        self.assertEqual(fake.unquiesce_calls, 1)

    def test_backup_death_before_ready_no_arm(self):
        # 就绪前死亡→不武装、exit 2、无解除调用（屏障从未激活）
        fake = FakeDb()
        code = self.run_orchestrator(fake, make_args(self.tmp, ["/bin/false"]))
        self.assertEqual(code, 2)
        self.assertEqual(len(fake.quiesce_calls), 0)
        self.assertEqual(fake.unquiesce_calls, 0)

    def test_probe_write_classification(self):
        class RespDb:
            def __init__(self, body):
                self.body = body
            def sql(self, text, ns=None, db=None, timeout=30):
                if isinstance(self.body, Exception):
                    raise self.body
                return self.body
        self.assertEqual(bq.probe_write(RespDb([{"status": "ERR", "result": "writes are quiesced"}])), "refused")
        self.assertEqual(bq.probe_write(RespDb([{"status": "OK", "result": []}])), "landed")
        self.assertEqual(bq.probe_write(RespDb(RuntimeError("boom"))), "unknown")


if __name__ == "__main__":
    unittest.main()
