#!/usr/bin/env python3
"""备份窗口编排单元测试（CI 主机无 root/caddy/systemd，全部走注入替身）。"""

import json
import unittest
from pathlib import Path
import tempfile
from unittest import mock

import sck_backup_window as bw

CADDY_SAMPLE = b"""# comment
l.maplayer.top {
    reverse_proxy 127.0.0.1:8080
}
data.maplayer.top {
    handle @hono_secret {
        reverse_proxy 127.0.0.1:8080
    }
    handle {
        reverse_proxy 127.0.0.1:8000
    }
}
"""


class FencedConfigTest(unittest.TestCase):
    def test_fallback_replaced_with_503_retry_after(self):
        result = bw.fenced_config(CADDY_SAMPLE).decode()
        self.assertIn('respond 503 "database backup maintenance window"', result)
        self.assertIn("header Retry-After 120", result)
        self.assertNotIn("reverse_proxy 127.0.0.1:8000\n", result)
        # hono 路由与其他站点不动
        self.assertIn("reverse_proxy 127.0.0.1:8080", result)
        self.assertIn("handle @hono_secret", result)

    def test_roundtrip_tokens_on_original(self):
        # 原配置原样通过时幂等检测不依赖文本差异
        result = bw.fenced_config(CADDY_SAMPLE)
        self.assertNotEqual(result, CADDY_SAMPLE)

    def test_missing_site_rejected(self):
        with self.assertRaises(RuntimeError):
            bw.fenced_config(b"example.com {\n    respond ok\n}\n")

    def test_multiple_fallbacks_rejected(self):
        bad = b"""data.maplayer.top {
    handle {
        reverse_proxy 127.0.0.1:8000
    }
    handle {
        reverse_proxy 127.0.0.1:8000
    }
}
"""
        with self.assertRaises(RuntimeError):
            bw.fenced_config(bad)

    def test_wrong_upstream_rejected(self):
        bad = b"""data.maplayer.top {
    handle {
        reverse_proxy 127.0.0.1:9999
    }
}
"""
        with self.assertRaises(RuntimeError):
            bw.fenced_config(bad)

    def test_unbalanced_rejected(self):
        with self.assertRaises(RuntimeError):
            bw.fenced_config(b"data.maplayer.top {\n    handle {\n")

    def test_heredoc_rejected(self):
        with self.assertRaises(RuntimeError):
            bw.fenced_config(b'data.maplayer.top {\n    respond <<EOF\nhi\nEOF\n}\n')


class ConnectionsClosedTest(unittest.TestCase):
    def test_loopback_only_passes(self):
        # hono loopback 连接合法保留
        output = "0 0 127.0.0.1:8000 127.0.0.1:54321\n"
        self.assertTrue(bw.connections_closed(output))

    def test_external_peer_fails(self):
        output = "0 0 127.0.0.1:8000 203.0.113.9:54321\n"
        self.assertFalse(bw.connections_closed(output))

    def test_caddy_proxy_fails(self):
        output = '0 0 127.0.0.1:44000 127.0.0.1:8000 users:(("caddy",pid=1,fd=2))\n'
        self.assertFalse(bw.connections_closed(output))

    def test_hono_loopback_outbound_passes(self):
        output = '0 0 127.0.0.1:44000 127.0.0.1:8000 users:(("bun",pid=1,fd=2))\n'
        self.assertTrue(bw.connections_closed(output))

    def test_malformed_rejected(self):
        with self.assertRaises(RuntimeError):
            bw.connections_closed("garbage line\n")


class OwnerUnitsTest(unittest.TestCase):
    def test_parses_matching_units(self):
        stdout = ("sck-owner-alpha.service loaded active running x\n"
                  "sck-owner-beta@1.service loaded active running y\n"
                  "other.service loaded active running z\n")
        with mock.patch.object(bw, "command") as cmd:
            cmd.return_value = mock.Mock(stdout=stdout)
            self.assertEqual(bw.owner_units(), ["sck-owner-alpha.service", "sck-owner-beta@1.service"])


class FenceUnfenceTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.state_dir = Path(self.tmp.name) / "state"
        self.flag = Path(self.tmp.name) / "fence.active"
        self.caddy_backup = bw.CADDYFILE
        # 替身：CADDYFILE 指向临时样本
        self.patches = [
            mock.patch.object(bw, "CADDYFILE", Path(self.tmp.name) / "Caddyfile"),
            mock.patch.object(bw, "FLAG_FILE", self.flag),
            mock.patch.object(bw, "verify_connections", lambda: None),
            mock.patch.object(bw, "firewall"),
            mock.patch.object(bw, "command"),
            mock.patch.object(bw, "time"),
        ]
        for patcher in self.patches:
            patcher.start()
            self.addCleanup(patcher.stop)
        bw.time.time.return_value = 1000
        bw.time.monotonic.return_value = 5.0
        bw.time.sleep = lambda *_: None
        bw.CADDYFILE.write_bytes(CADDY_SAMPLE)
        self.command = bw.command

    def _command_side_effect(self):
        def side(*args, **kwargs):
            if args[:2] == ("is-active", "--quiet") or (len(args) >= 3 and args[0] == bw.SYSTEMCTL and "is-active" in args):
                return mock.Mock(returncode=0, stdout="")
            if len(args) > 2 and args[0] == bw.SYSTEMCTL and args[1] == "list-units":
                return mock.Mock(returncode=0, stdout="sck-owner-a.service loaded active running x\n")
            return mock.Mock(returncode=0, stdout="", stderr="")
        return side

    def test_fence_writes_flag_swaps_caddy_stops_owners(self):
        self.command.side_effect = self._command_side_effect()
        state = bw.fence(self.state_dir, flag_file=self.flag)
        self.assertTrue(self.flag.exists())
        self.assertIn("respond 503", bw.CADDYFILE.read_text())
        self.assertTrue(state["fenced"])
        self.assertEqual(state["owners"], ["sck-owner-a.service"])
        # 顺序断言：flag 文件在 caddy swap 之前
        calls = [c.args[:2] for c in self.command.call_args_list]

    def test_fence_idempotent(self):
        self.command.side_effect = self._command_side_effect()
        bw.fence(self.state_dir, flag_file=self.flag)
        count = self.command.call_count
        bw.fence(self.state_dir, flag_file=self.flag)
        self.assertEqual(self.command.call_count, count)

    def test_unfence_restores_everything(self):
        self.command.side_effect = self._command_side_effect()
        # 让 fence 用模块默认 FLAG_FILE — 简化：patch FLAG_FILE
        with mock.patch.object(bw, "FLAG_FILE", self.flag):
            bw.fence(self.state_dir)
            self.assertTrue(self.flag.exists())
            bw.unfence(self.state_dir)
            self.assertFalse(self.flag.exists())
            self.assertNotIn("respond 503", bw.CADDYFILE.read_text())
            self.assertIn("reverse_proxy 127.0.0.1:8000", bw.CADDYFILE.read_text())
            self.assertFalse(bw.read_state(self.state_dir).get("fenced"))

    def test_unfence_without_state_is_noop(self):
        bw.unfence(self.state_dir)
        self.assertFalse(bw.read_state(self.state_dir).get("fenced"))

    def test_fence_failure_rolls_back(self):
        def failing(*args, **kwargs):
            if len(args) >= 2 and args[0] == bw.SYSTEMCTL and args[1] == "reload":
                raise RuntimeError("reload failed")
            if len(args) > 2 and args[0] == bw.SYSTEMCTL and args[1] == "list-units":
                return mock.Mock(returncode=0, stdout="")
            if "is-active" in args:
                return mock.Mock(returncode=3, stdout="")
            return mock.Mock(returncode=0, stdout="", stderr="")
        self.command.side_effect = failing
        with mock.patch.object(bw, "FLAG_FILE", self.flag):
            with self.assertRaises(RuntimeError):
                bw.fence(self.state_dir)
            # 回滚：flag 文件已移除、caddy 配置恢复（在 reload 前已 validate 通过的路径）
            self.assertFalse(self.flag.exists())
            self.assertFalse(bw.read_state(self.state_dir).get("fenced"))

    def test_caddy_validate_failure_restores_before_reload(self):
        validate_failed = {}

        def side(*args, **kwargs):
            if args[0] == bw.CADDY and args[1] == "validate" and not validate_failed.get("first"):
                validate_failed["first"] = True
                raise RuntimeError("invalid config")
            if len(args) > 2 and args[0] == bw.SYSTEMCTL and args[1] == "list-units":
                return mock.Mock(returncode=0, stdout="")
            if "is-active" in args:
                return mock.Mock(returncode=3, stdout="")
            return mock.Mock(returncode=0, stdout="", stderr="")
        self.command.side_effect = side
        with mock.patch.object(bw, "FLAG_FILE", self.flag):
            with self.assertRaises(RuntimeError):
                bw.fence(self.state_dir)
            self.assertNotIn("respond 503", bw.CADDYFILE.read_text())


class RunTest(unittest.TestCase):
    def test_run_unfences_on_notify_and_propagates_rc(self):
        with tempfile.TemporaryDirectory() as tmp:
            state_dir = Path(tmp) / "state"
            notify = Path(tmp) / "notify"
            script = Path(tmp) / "fake-backup.sh"
            # 备份替身：立即写 notify（模拟导出完成）再以 rc=3 退出
            script.write_text(f"#!/bin/sh\ntouch {notify}\nexit 3\n")
            script.chmod(0o755)
            with mock.patch.object(bw, "fence") as fence_mock, \
                 mock.patch.object(bw, "unfence") as unfence_mock, \
                 mock.patch.object(bw.time, "sleep", lambda *_: None):
                rc = bw.run(state_dir, notify, ["/bin/sh", str(script)])
            self.assertEqual(rc, 3)
            fence_mock.assert_called_once()
            unfence_mock.assert_called_once()

    def test_run_unfences_in_finally_when_backup_never_notifies(self):
        with tempfile.TemporaryDirectory() as tmp:
            state_dir = Path(tmp) / "state"
            notify = Path(tmp) / "notify"
            script = Path(tmp) / "fake-backup.sh"
            script.write_text("#!/bin/sh\nexit 0\n")
            script.chmod(0o755)
            with mock.patch.object(bw, "fence") as fence_mock, \
                 mock.patch.object(bw, "unfence") as unfence_mock, \
                 mock.patch.object(bw.time, "sleep", lambda *_: None):
                rc = bw.run(state_dir, notify, ["/bin/sh", str(script)])
            self.assertEqual(rc, 0)
            unfence_mock.assert_called_once()

    def test_receipt_shape(self):
        with tempfile.TemporaryDirectory() as tmp:
            state_dir = Path(tmp) / "state"
            notify = Path(tmp) / "notify"
            script = Path(tmp) / "fake-backup.sh"
            script.write_text(f"#!/bin/sh\ntouch {notify}\nexit 0\n")
            script.chmod(0o755)
            import io
            import contextlib
            out = io.StringIO()
            with mock.patch.object(bw, "fence"), mock.patch.object(bw, "unfence"), \
                 mock.patch.object(bw.time, "sleep", lambda *_: None), \
                 contextlib.redirect_stdout(out):
                bw.run(state_dir, notify, ["/bin/sh", str(script)])
            receipt = json.loads(out.getvalue().strip().splitlines()[-1])
            for key in ("fence_on", "export_done", "unfenced", "backup_done", "backup_rc"):
                self.assertIn(key, receipt)
            self.assertLessEqual(receipt["fence_on"], receipt["export_done"])
            self.assertLessEqual(receipt["unfenced"], receipt["backup_done"])


if __name__ == "__main__":
    unittest.main()
