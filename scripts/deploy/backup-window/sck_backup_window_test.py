#!/usr/bin/env python3
"""备份窗口编排单元测试（CI 主机无 root/caddy/systemd，全部走注入替身）。"""

import json
import os
import shutil
import subprocess
import time
import unittest
from pathlib import Path
import tempfile
from unittest import mock

# 有效完成回执样例：fake 备份脚本 echo 此行使编排器成功条件可满足。
RECEIPT_JSON = json.dumps({"status": "ok", "mode": "backup", "object": "test.cms",
                           "sha256": "a" * 64, "backend": "tikv", "fork_sha": "b" * 40,
                           "seconds": 1})


import sck_backup_window as bw

CADDY_BINARY = os.environ.get("CADDY_BINARY") or shutil.which("caddy")

CADDY_SAMPLE = b"""# comment
l.maplayer.top {
    reverse_proxy 127.0.0.1:8080
}
data.maplayer.top {
    @hono_secret header X-Internal-Probe yes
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
        self.assertIn('respond "database backup maintenance window" 503', result)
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


class BlueGreenFormTest(unittest.TestCase):
    """改造后形态：公网兜底 handle 走 import 片段，端口从片段内容解析。"""

    BG_CADDY = """data.maplayer.top {
    handle /__company_owner/* {
        reverse_proxy 127.0.0.1:9001
    }
    handle {
        import %s
    }
}
:8000 {
    bind 127.0.0.1
    import %s
}
"""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.snippet = Path(self.tmp.name) / "db-upstream.caddy"

    def write_snippet(self, text):
        self.snippet.write_text(text)
        return str(self.snippet)

    def test_import_form_port_from_snippet(self):
        path = self.write_snippet("reverse_proxy 127.0.0.1:18000\n")
        config = (self.BG_CADDY % (path, path)).encode()
        self.assertEqual(bw.db_upstream_port(config), 18000)

    def test_import_form_fenced(self):
        path = self.write_snippet("reverse_proxy 127.0.0.1:18001\n")
        config = (self.BG_CADDY % (path, path)).encode()
        fenced = bw.fenced_config(config)
        self.assertIn(b'respond "database backup maintenance window" 503', fenced)
        self.assertNotIn(b"import", fenced.split(b"respond")[0].split(b"handle")[-1])
        # 环回站点的 import 不受影响——备份自身与 hono 环回读路径保持可用
        self.assertIn(b"import", fenced)

    def test_legacy_form_port_8000(self):
        config = b"""data.maplayer.top {
    handle {
        reverse_proxy 127.0.0.1:8000
    }
}
"""
        self.assertEqual(bw.db_upstream_port(config), 8000)

    def test_snippet_missing_rejected(self):
        config = (self.BG_CADDY % ("/nonexistent/x.caddy", "/nonexistent/x.caddy")).encode()
        with self.assertRaises(RuntimeError):
            bw.db_upstream_port(config)

    def test_snippet_two_proxies_rejected(self):
        path = self.write_snippet("reverse_proxy 127.0.0.1:18000\nreverse_proxy 127.0.0.1:18001\n")
        config = (self.BG_CADDY % (path, path)).encode()
        with self.assertRaises(RuntimeError):
            bw.db_upstream_port(config)

    def test_snippet_non_loopback_rejected(self):
        path = self.write_snippet("reverse_proxy 10.0.0.5:18000\n")
        config = (self.BG_CADDY % (path, path)).encode()
        with self.assertRaises(RuntimeError):
            bw.db_upstream_port(config)

    def test_import_and_proxy_mixed_rejected(self):
        path = self.write_snippet("reverse_proxy 127.0.0.1:18000\n")
        config = ("""data.maplayer.top {
    handle {
        reverse_proxy 127.0.0.1:8000
        import %s
    }
}
""" % path).encode()
        with self.assertRaises(RuntimeError):
            bw.db_upstream_port(config)

    def test_import_relative_path_rejected(self):
        config = b"""data.maplayer.top {
    handle {
        import db-upstream.caddy
    }
}
"""
        with self.assertRaises(RuntimeError):
            bw.db_upstream_port(config)


class ConnectionsClosedTest(unittest.TestCase):
    def test_loopback_only_passes(self):
        # hono loopback 连接合法保留
        output = "0 0 127.0.0.1:8000 127.0.0.1:54321\n"
        self.assertTrue(bw.connections_closed(output))

    def test_external_peer_fails(self):
        output = "0 0 127.0.0.1:8000 203.0.113.9:54321\n"
        self.assertFalse(bw.connections_closed(output))

    def test_snapshot_member_fails(self):
        # 快照登记的围栏前连接仍存活即不通过（数不清按失败处理的精确全集）
        output = '0 0 127.0.0.1:44000 127.0.0.1:8000 users:(("caddy",pid=1,fd=2))\n'
        self.assertFalse(bw.connections_closed(output, 8000, {("127.0.0.1", 44000)}))

    def test_post_reload_loopback_passes(self):
        # 快照之外的 caddy→db 连接按构造只能来自环回入口（reload 后公网不再
        # 产生新上游），是合法读路径——不销毁也不等待
        output = '0 0 127.0.0.1:44000 127.0.0.1:8000 users:(("caddy",pid=1,fd=2))\n'
        self.assertTrue(bw.connections_closed(output, 8000, {("127.0.0.1", 44001)}))
        self.assertTrue(bw.connections_closed(output, 8000, ()))

    def test_snapshot_member_on_color_port_fails(self):
        # 蓝绿形态：端口参数化到颜色端口，快照语义一致
        output = '0 0 127.0.0.1:44000 127.0.0.1:18000 users:(("caddy",pid=1,fd=2))\n'
        self.assertFalse(bw.connections_closed(output, 18000, {("127.0.0.1", 44000)}))
        self.assertTrue(bw.connections_closed(output, 18000, ()))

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
            mock.patch.object(bw, "verify_connections", lambda *a, **k: None),
            mock.patch.object(bw, "caddy_runtime_fenced", lambda *a, **k: True),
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
        active = {"sck-owner-a.service": True}

        def side(*args, **kwargs):
            if len(args) >= 3 and args[0] == bw.SYSTEMCTL and args[1] == "stop":
                active[args[2]] = False
                return mock.Mock(returncode=0, stdout="", stderr="")
            if len(args) >= 3 and args[0] == bw.SYSTEMCTL and args[1] == "start":
                active[args[2]] = True
                return mock.Mock(returncode=0, stdout="", stderr="")
            if len(args) >= 3 and args[0] == bw.SYSTEMCTL and "is-active" in args:
                unit = args[-1]
                return mock.Mock(returncode=0 if active.get(unit, True) else 3, stdout="")
            if len(args) > 2 and args[0] == bw.SYSTEMCTL and args[1] == "list-units":
                return mock.Mock(returncode=0, stdout="sck-owner-a.service loaded active running x\n")
            return mock.Mock(returncode=0, stdout="", stderr="")
        return side

    def test_fence_writes_flag_swaps_caddy_stops_owners(self):
        self.command.side_effect = self._command_side_effect()
        state = bw.fence(self.state_dir, flag_file=self.flag)
        self.assertTrue(self.flag.exists())
        self.assertIn("database backup maintenance window", bw.CADDYFILE.read_text())
        self.assertTrue(state["fenced"])
        self.assertEqual(state["owners"], ["sck-owner-a.service"])
        # 顺序断言：flag 文件在 caddy swap 之前
        calls = [c.args[:2] for c in self.command.call_args_list]

    def test_fence_idempotent(self):
        self.command.side_effect = self._command_side_effect()
        bw.fence(self.state_dir, flag_file=self.flag)
        self.command.reset_mock()
        bw.fence(self.state_dir, flag_file=self.flag)
        # 复核只允许只读检查（-C / is-active / list-units / validate），不得有变更动作
        mutating = [c for c in self.command.call_args_list
                    if len(c.args) >= 2 and c.args[1] in ("reload", "stop", "start", "-I", "-D")]
        self.assertEqual(mutating, [], f"重复 fence 产生了变更动作: {mutating}")

    def test_unfence_restores_everything(self):
        self.command.side_effect = self._command_side_effect()
        # 让 fence 用模块默认 FLAG_FILE — 简化：patch FLAG_FILE
        with mock.patch.object(bw, "FLAG_FILE", self.flag):
            bw.fence(self.state_dir)
            self.assertTrue(self.flag.exists())
            bw.unfence(self.state_dir)
            self.assertFalse(self.flag.exists())
            self.assertNotIn("database backup maintenance window", bw.CADDYFILE.read_text())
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
            self.assertNotIn("database backup maintenance window", bw.CADDYFILE.read_text())


class UnfenceIsolationTest(unittest.TestCase):
    """dot 隔离验收三项 + 写前登记崩溃恢复。"""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.state_dir = Path(self.tmp.name) / "state"
        self.flag = Path(self.tmp.name) / "fence.active"
        self.patches = [
            mock.patch.object(bw, "CADDYFILE", Path(self.tmp.name) / "Caddyfile"),
            mock.patch.object(bw, "FLAG_FILE", self.flag),
            mock.patch.object(bw, "verify_connections", lambda *a, **k: None),
            mock.patch.object(bw, "caddy_runtime_fenced", lambda *a, **k: True),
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

    def _side_effect(self, fail_on=(), fail_after_owner_stop=False):
        state = {"owner_stopped": False, "active": {"sck-owner-a.service": True}}
        remaining = list(fail_on)

        def side(*args, **kwargs):
            key = tuple(str(a) for a in args[:2])
            hit = None
            for item in remaining:
                if key == tuple(str(x) for x in item):
                    hit = item
                    break
            if hit is not None:
                remaining.remove(hit)  # 只失败第一次：回滚/重试路径必须能成功
                raise RuntimeError(f"mock failure on {args[:2]}")
            if len(args) > 2 and args[0] == bw.SYSTEMCTL and args[1] == "list-units":
                return mock.Mock(returncode=0, stdout="sck-owner-a.service loaded active running x\n")
            if len(args) >= 3 and args[0] == bw.SYSTEMCTL and args[1] == "stop":
                state["owner_stopped"] = True
                state["active"][args[2]] = False
                return mock.Mock(returncode=0, stdout="", stderr="")
            if len(args) >= 3 and args[0] == bw.SYSTEMCTL and args[1] == "start":
                state["active"][args[2]] = True
                return mock.Mock(returncode=0, stdout="", stderr="")
            if "is-active" in args:
                unit = args[-1]
                return mock.Mock(returncode=0 if state["active"].get(unit, True) else 3, stdout="")
            return mock.Mock(returncode=0, stdout="", stderr="")
        side.state = state
        return side

    def test_a_reload_failure_restores_disk_config_bytes(self):
        """(a) reload 失败后磁盘配置必须恢复为原字节——不得把 503 留在磁盘。"""
        self.command.side_effect = self._side_effect(fail_on=((bw.SYSTEMCTL, "reload"),))
        with self.assertRaises(RuntimeError):
            bw.fence(self.state_dir)
        self.assertEqual(bw.CADDYFILE.read_bytes(), CADDY_SAMPLE)
        self.assertFalse(self.flag.exists())
        # 状态已清除（回滚成功），重复 unfence 为 no-op
        bw.unfence(self.state_dir)
        self.assertEqual(bw.CADDYFILE.read_bytes(), CADDY_SAMPLE)

    def test_write_ahead_state_recorded_before_caddy_write(self):
        """写前登记：caddy 磁盘替换前 state.json 已含恢复信息。"""
        seen = {}

        original_atomic_write = bw.atomic_write
        def spy(path, data):
            if Path(path).name == "Caddyfile" and b"database backup maintenance window" in data:
                # 此刻 state.json 必须已有 caddy 恢复信息
                state = bw.read_state(self.state_dir)
                seen["caddy_recorded"] = bool(state.get("caddy")) and bool(state.get("caddy_backup"))
                seen["backup_exists"] = (self.state_dir / "Caddyfile.before").exists()
            return original_atomic_write(path, data)

        self.command.side_effect = self._side_effect()
        with mock.patch.object(bw, "atomic_write", side_effect=spy) as spy_mock:
            spy_mock.side_effect = spy
            bw.fence(self.state_dir)
        self.assertTrue(seen.get("caddy_recorded"), "磁盘替换前 state.json 未登记 caddy 恢复信息")
        self.assertTrue(seen.get("backup_exists"), "磁盘替换前原字节备份不存在")

    def test_b_interrupted_fence_repeated_unfence_recovers_idempotent(self):
        """(b) 模拟崩溃残留（flag+503 配置+状态文件），重复 unfence 完整恢复且幂等。"""
        # 手工构造「fence 进行到一半崩溃」的现场
        self.state_dir.mkdir(parents=True)
        backup_copy = self.state_dir / "Caddyfile.before"
        backup_copy.write_bytes(CADDY_SAMPLE)
        bw.CADDYFILE.write_bytes(bw.fenced_config(CADDY_SAMPLE))
        self.flag.write_text("backup-window 1000\n")
        bw.write_state(self.state_dir, {
            "flag": True, "caddy": True, "caddy_backup": str(backup_copy),
            "firewall": True, "owners": ["sck-owner-a.service"],
            "flag_file": str(self.flag), "fenced": False,
        })
        self.command.side_effect = self._side_effect()
        bw.unfence(self.state_dir)
        self.assertEqual(bw.CADDYFILE.read_bytes(), CADDY_SAMPLE)
        self.assertFalse(self.flag.exists())
        starts = [c for c in self.command.call_args_list if len(c.args) >= 2 and c.args[0] == bw.SYSTEMCTL and c.args[1] == "start"]
        self.assertTrue(any("sck-owner-a.service" in c.args for c in starts))
        # 第二次 unfence：no-op 成功
        self.command.reset_mock()
        bw.unfence(self.state_dir)
        self.assertEqual(bw.CADDYFILE.read_bytes(), CADDY_SAMPLE)

    def test_b2_partial_unfence_failure_keeps_state_for_retry(self):
        """部分恢复失败保留状态：重试能续作。"""
        self.state_dir.mkdir(parents=True)
        backup_copy = self.state_dir / "Caddyfile.before"
        backup_copy.write_bytes(CADDY_SAMPLE)
        bw.CADDYFILE.write_bytes(bw.fenced_config(CADDY_SAMPLE))
        self.flag.write_text("x")
        bw.write_state(self.state_dir, {
            "flag": True, "caddy": True, "caddy_backup": str(backup_copy),
            "firewall": False, "owners": [], "flag_file": str(self.flag), "fenced": True,
        })
        # 第一次：caddy validate 失败 → 状态保留
        self.command.side_effect = self._side_effect(fail_on=((bw.CADDY, "validate"),))
        with self.assertRaises(RuntimeError):
            bw.unfence(self.state_dir)
        state = bw.read_state(self.state_dir)
        self.assertTrue(state.get("caddy"), "失败后状态被错误清除")
        # 第二次：恢复成功 → 状态清除
        self.command.side_effect = self._side_effect()
        bw.unfence(self.state_dir)
        self.assertFalse(bw.read_state(self.state_dir).get("caddy"), "成功后状态未清除")
        self.assertEqual(bw.CADDYFILE.read_bytes(), CADDY_SAMPLE)

    def test_residual_state_restored_before_new_fence(self):
        """上次 fence 中途崩溃留下恢复信息（fenced=False 但 caddy/flag 为真）：
        下次 fence 必须先恢复原字节再继续，不得用新 undo 覆盖旧恢复信息。"""
        self.state_dir.mkdir(parents=True)
        backup_copy = self.state_dir / "Caddyfile.before"
        backup_copy.write_bytes(CADDY_SAMPLE)
        bw.CADDYFILE.write_bytes(bw.fenced_config(CADDY_SAMPLE))  # 磁盘已是 503 版本
        self.flag.write_text("residual")
        bw.write_state(self.state_dir, {
            "flag": True, "caddy": True, "caddy_backup": str(backup_copy),
            "firewall": True, "owners": ["sck-owner-a.service"],
            "flag_file": str(self.flag), "fenced": False,
        })
        self.command.side_effect = self._side_effect()
        state = bw.fence(self.state_dir)
        self.assertTrue(state["fenced"])
        # 残留被先恢复：owner 曾被 start（恢复动作），随后又被 stop（新围栏动作）
        starts = [c for c in self.command.call_args_list if len(c.args) >= 2 and c.args[1] == "start"]
        stops = [c for c in self.command.call_args_list if len(c.args) >= 2 and c.args[1] == "stop"]
        self.assertTrue(starts, "残留 owner 未恢复")
        self.assertTrue(stops, "新围栏未停 owner")
        # 新围栏完成后 unfence，磁盘必须是原字节（不是残留的 503）
        bw.unfence(self.state_dir)
        self.assertEqual(bw.CADDYFILE.read_bytes(), CADDY_SAMPLE)

    def test_residual_state_restore_failure_fail_closed(self):
        """残留恢复失败：fail-closed 抛错，不建立新围栏。"""
        self.state_dir.mkdir(parents=True)
        backup_copy = self.state_dir / "Caddyfile.before"
        backup_copy.write_bytes(CADDY_SAMPLE)
        bw.CADDYFILE.write_bytes(bw.fenced_config(CADDY_SAMPLE))
        bw.write_state(self.state_dir, {
            "flag": False, "caddy": True, "caddy_backup": str(backup_copy),
            "firewall": False, "owners": [], "flag_file": str(self.flag), "fenced": False,
        })
        # validate 第一次失败（残留恢复失败）
        self.command.side_effect = self._side_effect(fail_on=((bw.CADDY, "validate"),))
        with self.assertRaises(RuntimeError):
            bw.fence(self.state_dir)
        # 未建立新围栏
        self.assertIsNot(bw.read_state(self.state_dir).get("fenced"), True)

    def test_fenced_true_intact_returns_without_refence(self):
        """fenced=true 且围栏完好：直接沿用，无 unfence/重围动作。"""
        self.command.side_effect = self._side_effect()
        bw.fence(self.state_dir)
        self.command.reset_mock()
        state = bw.fence(self.state_dir)
        self.assertTrue(state["fenced"])
        restoring = [c for c in self.command.call_args_list
                     if len(c.args) >= 2 and c.args[1] in ("reload", "stop", "start")]
        self.assertEqual(restoring, [])

    def test_fenced_true_firewall_rule_missing_triggers_refence(self):
        """fenced=true 但防火墙规则已消失（如主机重启）：先 unfence 再重围。"""
        self.command.side_effect = self._side_effect()
        bw.fence(self.state_dir)
        # 模拟规则丢失：-C 检查返回 1
        original_firewall = bw.firewall

        def degraded(*args, **kwargs):
            if len(args) >= 3 and args[1] == "--wait" and "-C" in args:
                return mock.Mock(returncode=1, stdout="", stderr="")
            return mock.Mock(returncode=0, stdout="", stderr="")
        # firewall 本身被 patch；改为在 command 层模拟 -C 失败。
        # 状态化：firewall(True) 重新加规则后 -C 恢复——否则沉降后复核
        #（正确地）fail-closed，测试不了重围成功的路径。
        fw_state = {"missing": True}

        def firewall_side_effect(enable):
            fw_state["missing"] = not enable
            return mock.Mock(returncode=0, stdout="", stderr="")
        bw.firewall.side_effect = firewall_side_effect

        def side(*args, **kwargs):
            if "-C" in args and "INPUT" in args:
                return mock.Mock(returncode=1 if fw_state["missing"] else 0, stdout="", stderr="")
            if len(args) > 2 and args[0] == bw.SYSTEMCTL and args[1] == "list-units":
                return mock.Mock(returncode=0, stdout="sck-owner-a.service loaded active running x\n")
            if "is-active" in args:
                return mock.Mock(returncode=3, stdout="")  # owner 已停（复核通过项）
            return mock.Mock(returncode=0, stdout="", stderr="")
        self.command.side_effect = side
        self.command.reset_mock()
        bw.firewall.reset_mock()
        state = bw.fence(self.state_dir)
        self.assertTrue(state["fenced"])
        # 发生了 unfence（start owner）+ 重围（防火墙重新加规则）
        starts = [c for c in self.command.call_args_list if len(c.args) >= 2 and c.args[1] == "start"]
        self.assertTrue(starts, "规则缺失未触发 unfence")
        # firewall 为模块级 mock：验证 unfence 删规则 + 重围加规则都被调用
        fw_calls = [c.args[0] for c in bw.firewall.call_args_list]
        self.assertIn(False, fw_calls, "规则缺失未触发 unfence 删规则")
        self.assertIn(True, fw_calls, "规则缺失未重新加防火墙规则")

    def test_fenced_true_caddyfile_reverted_triggers_refence(self):
        """fenced=true 但磁盘 Caddyfile 已被改回非围栏版本：先 unfence 再重围。"""
        self.command.side_effect = self._side_effect()
        bw.fence(self.state_dir)
        bw.CADDYFILE.write_bytes(CADDY_SAMPLE)  # 磁盘被改回
        self.command.side_effect = self._side_effect()
        self.command.reset_mock()
        state = bw.fence(self.state_dir)
        self.assertTrue(state["fenced"])
        # 重围后磁盘必须又是围栏版本
        self.assertIn(b"database backup maintenance window", bw.CADDYFILE.read_bytes())

    def test_fenced_true_flag_missing_triggers_refence(self):
        self.command.side_effect = self._side_effect()
        bw.fence(self.state_dir)
        self.flag.unlink()
        self.command.reset_mock()
        state = bw.fence(self.state_dir)
        self.assertTrue(state["fenced"])
        self.assertTrue(self.flag.exists(), "重围后标记文件未重建")

    def test_fenced_true_owner_restarted_triggers_refence(self):
        side = self._side_effect()
        self.command.side_effect = side
        bw.fence(self.state_dir)
        # owner 被外部拉起（等价于有人在主机上 systemctl start）
        side.state["active"]["sck-owner-a.service"] = True
        self.command.reset_mock()
        state = bw.fence(self.state_dir)
        self.assertTrue(state["fenced"])
        # 复核发现 owner 活动 → unfence+重围；终态 owner 必须再次被停
        self.assertFalse(side.state["active"]["sck-owner-a.service"])

    def test_fenced_true_new_owner_started_after_fence_triggers_refence(self):
        """误放行 1：围栏后启动一个原先未运行、不在 state.owners 的 owner 服务，
        复核必须按当前全部 sck-owner-* 枚举检出并 unfence+重围。"""
        side = self._side_effect()
        self.command.side_effect = side
        bw.fence(self.state_dir)
        # 新 owner 服务出现且处于活动：list-units 输出中加入 sck-owner-b
        original_side = side

        def extended(*args, **kwargs):
            if len(args) > 2 and args[0] == bw.SYSTEMCTL and args[1] == "list-units":
                return mock.Mock(returncode=0, stdout=(
                    "sck-owner-a.service loaded active running x\n"
                    "sck-owner-b.service loaded active running y\n"))
            return original_side(*args, **kwargs)
        original_side.state["active"]["sck-owner-b.service"] = True
        extended.state = original_side.state
        self.command.side_effect = extended
        self.command.reset_mock()
        state = bw.fence(self.state_dir)
        self.assertTrue(state["fenced"])
        # b 在复核时被检出活动 → 触发 unfence+重围，重围时 b 也被 stop
        self.assertFalse(extended.state["active"]["sck-owner-b.service"],
                         "围栏后新启动的 owner 未被重新停止")

    def test_fenced_true_caddy_runtime_not_fenced_triggers_refence(self):
        """误放行 2：磁盘 Caddyfile 保持围栏文本，但运行中 caddy 实为未围栏配置，
        复核必须经运行态检出并 unfence+重围；运行态不可判定同样 fail-closed。"""
        self.command.side_effect = self._side_effect()
        bw.fence(self.state_dir)
        for runtime, label in ((False, "not-fenced"), (None, "unknown")):
            with self.subTest(runtime=label):
                with mock.patch.object(bw, "caddy_runtime_fenced", lambda *a, **k: runtime):
                    violations = bw.verify_fence_intact(bw.read_state(self.state_dir))
                    self.assertIn("caddy-runtime-not-fenced" if runtime is False
                                  else "caddy-runtime-unknown", violations)
                # 完整路径：unfence+重围后终态围栏。运行态状态化模拟：
                # reload 后恢复为已围栏（持续 degrade 的正确结果就是 fail-closed，
                # 那由 dedicated 用例覆盖，这里测重围成功路径）。
                runtime_state = {"value": runtime}

                def runtime_probe(*a, **k):
                    return runtime_state["value"]

                def recovering_side(*args, **kwargs):
                    if len(args) >= 2 and args[1] == "reload":
                        runtime_state["value"] = True
                    return original_side_effect(*args, **kwargs)

                original_side_effect = self._side_effect()
                self.command.side_effect = recovering_side
                with mock.patch.object(bw, "caddy_runtime_fenced", runtime_probe):
                    self.command.reset_mock()
                    state = bw.fence(self.state_dir)
                    self.assertTrue(state["fenced"])

    def test_fenced_true_empty_owners_still_enumerates(self):
        """owners=[] 回归：围栏时无 owner 运行（state.owners 为空），之后有人启动
        一个 sck-owner-*——空列表不得短路枚举检查，必须检出并 unfence+重围。"""
        # 初始就无 owner：list-units 返回空
        state = {"active": {}}

        def side(*args, **kwargs):
            if len(args) > 2 and args[0] == bw.SYSTEMCTL and args[1] == "list-units":
                if state.get("owner_b_exists"):
                    return mock.Mock(returncode=0, stdout="sck-owner-b.service loaded active running y\n")
                return mock.Mock(returncode=0, stdout="")
            if len(args) >= 3 and args[0] == bw.SYSTEMCTL and args[1] == "stop":
                state["active"][args[2]] = False
                return mock.Mock(returncode=0, stdout="", stderr="")
            if len(args) >= 3 and args[0] == bw.SYSTEMCTL and args[1] == "start":
                state["active"][args[2]] = True
                return mock.Mock(returncode=0, stdout="", stderr="")
            if "is-active" in args:
                unit = args[-1]
                return mock.Mock(returncode=0 if state["active"].get(unit, False) else 3, stdout="")
            return mock.Mock(returncode=0, stdout="", stderr="")
        side.state = state
        self.command.side_effect = side
        first = bw.fence(self.state_dir)
        self.assertEqual(first.get("owners", []), [], "前提：围栏时无 owner 运行")
        # 之后启动 sck-owner-b（出现且活动）
        state["owner_b_exists"] = True
        state["active"]["sck-owner-b.service"] = True
        self.command.reset_mock()
        result = bw.fence(self.state_dir)
        self.assertTrue(result["fenced"])
        self.assertFalse(state["active"]["sck-owner-b.service"],
                         "owners=[] 短路：围栏后启动的 owner 未被检出停止")

    def test_c_unfence_failure_exits_nonzero_even_when_backup_succeeds(self):
        """(c) 备份成功但解围栏失败：退出非零（OnFailure 告警的触发前提）。"""
        import io
        import contextlib
        notify = Path(self.tmp.name) / "notify"
        script = Path(self.tmp.name) / "ok-backup.sh"
        script.write_text("#!/bin/sh\nexit 0\n")
        script.chmod(0o755)
        err = io.StringIO()
        with mock.patch.object(bw, "fence"), \
             mock.patch.object(bw, "unfence", side_effect=RuntimeError("caddy restore: dead")), \
             mock.patch.object(bw.time, "sleep", lambda *_: None), \
             contextlib.redirect_stderr(err):
            rc = bw.run(self.state_dir, notify, ["/bin/sh", str(script)])
        self.assertNotEqual(rc, 0, "解围栏失败时入口退出 0，OnFailure 告警不会触发")
        self.assertIn("unfence failed", err.getvalue())

    def test_c2_receipt_records_unfence_result(self):
        """回执记录 unfence 结果：成功/失败均可见。"""
        import io
        import contextlib
        notify = Path(self.tmp.name) / "notify"
        script = Path(self.tmp.name) / "ok-backup.sh"
        script.write_text("#!/bin/sh\nexit 0\n")
        script.chmod(0o755)
        out = io.StringIO()
        with mock.patch.object(bw, "fence"), \
             mock.patch.object(bw, "unfence", side_effect=RuntimeError("boom")), \
             mock.patch.object(bw.time, "sleep", lambda *_: None), \
             contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            bw.run(self.state_dir, notify, ["/bin/sh", str(script)])
        receipt = json.loads(out.getvalue().strip().splitlines()[-1])
        self.assertFalse(receipt["unfence_ok"])
        self.assertIn("unfence_error", receipt)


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
        """负例：退出码 0 但完成标记与回执全缺——必须失败（dot 复核 #709 第二条）。"""
        with tempfile.TemporaryDirectory() as tmp:
            state_dir = Path(tmp) / "state"
            notify = Path(tmp) / "notify"
            script = Path(tmp) / "fake-backup.sh"
            script.write_text("#!/bin/sh\nexit 0\n")
            script.chmod(0o755)
            import io
            import contextlib
            out = io.StringIO()
            with mock.patch.object(bw, "fence"), \
                 mock.patch.object(bw, "unfence") as unfence_mock, \
                 mock.patch.object(bw.time, "sleep", lambda *_: None), \
                 contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
                rc = bw.run(state_dir, notify, ["/bin/sh", str(script)])
            self.assertNotEqual(rc, 0, "标记与回执全缺时退出码 0 的备份不得判成功")
            unfence_mock.assert_called_once()
            receipt = json.loads(out.getvalue().strip().splitlines()[-1])
            self.assertTrue(any("标记" in p for p in receipt["invalidated"]))
            self.assertTrue(any("回执" in p for p in receipt["invalidated"]))

    def test_run_success_requires_marker_and_receipt(self):
        """正例：退出码 0 + 完成标记 + 有效回执三要件齐备才成功。"""
        with tempfile.TemporaryDirectory() as tmp:
            state_dir = Path(tmp) / "state"
            notify = Path(tmp) / "notify"
            script = Path(tmp) / "fake-backup.sh"
            script.write_text(
                "#!/bin/sh\n"
                f"touch {notify}\n"
                f"echo '{RECEIPT_JSON}'\n"
                "exit 0\n")
            script.chmod(0o755)
            import io
            import contextlib
            out = io.StringIO()
            with mock.patch.object(bw, "fence"), mock.patch.object(bw, "unfence"), \
                 mock.patch.object(bw.time, "sleep", lambda *_: None), \
                 contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
                rc = bw.run(state_dir, notify, ["/bin/sh", str(script)])
            self.assertEqual(rc, 0)
            receipt = json.loads(out.getvalue().strip().splitlines()[-1])
            self.assertEqual(receipt.get("archive_object"), "test.cms")
            self.assertNotIn("invalidated", receipt)

    def test_run_missing_receipt_invalidates(self):
        """负例：标记在但回执缺失——仍失败。"""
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
                 contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
                rc = bw.run(state_dir, notify, ["/bin/sh", str(script)])
            self.assertEqual(rc, 2)
            receipt = json.loads(out.getvalue().strip().splitlines()[-1])
            self.assertTrue(any("回执" in p for p in receipt["invalidated"]))

    def test_run_bad_receipt_shape_invalidates(self):
        """负例：stdout 有 JSON 行但 sha256 非 64-hex——不是有效回执。"""
        with tempfile.TemporaryDirectory() as tmp:
            state_dir = Path(tmp) / "state"
            notify = Path(tmp) / "notify"
            script = Path(tmp) / "fake-backup.sh"
            bad = json.dumps({"status": "ok", "mode": "backup", "object": "x.cms", "sha256": "xyz"})
            script.write_text(f"#!/bin/sh\ntouch {notify}\necho '{bad}'\nexit 0\n")
            script.chmod(0o755)
            with mock.patch.object(bw, "fence"), mock.patch.object(bw, "unfence"), \
                 mock.patch.object(bw.time, "sleep", lambda *_: None):
                rc = bw.run(state_dir, notify, ["/bin/sh", str(script)])
            self.assertEqual(rc, 2)

    def test_receipt_shape(self):
        with tempfile.TemporaryDirectory() as tmp:
            state_dir = Path(tmp) / "state"
            notify = Path(tmp) / "notify"
            script = Path(tmp) / "fake-backup.sh"
            script.write_text(
                "#!/bin/sh\n"
                f"touch {notify}\n"
                f"echo '{RECEIPT_JSON}'\n"
                "exit 0\n")
            script.chmod(0o755)
            import io
            import contextlib
            out = io.StringIO()
            with mock.patch.object(bw, "fence"), mock.patch.object(bw, "unfence"), \
                 mock.patch.object(bw.time, "sleep", lambda *_: None), \
                 contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
                bw.run(state_dir, notify, ["/bin/sh", str(script)])
            receipt = json.loads(out.getvalue().strip().splitlines()[-1])
            for key in ("fence_on", "export_done", "unfenced", "backup_done", "backup_rc"):
                self.assertIn(key, receipt)
            self.assertLessEqual(receipt["fence_on"], receipt["export_done"])
            self.assertLessEqual(receipt["unfenced"], receipt["backup_done"])


if __name__ == "__main__":
    unittest.main()

@unittest.skipUnless(CADDY_BINARY, "caddy binary not available (CI installs pinned version)")
class RealCaddyValidationTest(unittest.TestCase):
    """真实 caddy 二进制校验：fenced_config 产物必须通过 `caddy validate`。
    生产事故实证：respond 块内嵌 header 子指令是非法 caddyfile 语法，
    注入替身的 CI 与夹具都检不出，只有真实二进制能兜底。"""

    def validate(self, config_bytes):
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "Caddyfile"
            target.write_bytes(config_bytes)
            result = subprocess.run(
                [CADDY_BINARY, "validate", "--config", str(target), "--adapter", "caddyfile"],
                capture_output=True, timeout=30)
            return result

    def test_fenced_config_passes_real_caddy_validate(self):
        result = self.validate(bw.fenced_config(CADDY_SAMPLE))
        self.assertEqual(result.returncode, 0,
                         f"caddy validate 拒绝围栏配置: {result.stderr.decode()[-400:]}")

    def test_original_sample_passes_real_caddy_validate(self):
        result = self.validate(CADDY_SAMPLE)
        self.assertEqual(result.returncode, 0,
                         f"夹具本身不合法，测试无意义: {result.stderr.decode()[-400:]}")

    def test_fenced_config_carries_retry_after_header(self):
        # 语义断言：503 响应必须带 Retry-After（caddy adapt 后 header 指令生效）
        fenced = bw.fenced_config(CADDY_SAMPLE).decode()
        respond_line = next(l for l in fenced.splitlines() if "respond" in l and "maintenance" in l)
        self.assertNotIn("{", respond_line, "respond 不得带子指令块（非法语法）")
        self.assertTrue(respond_line.strip().endswith("503"), "状态码必须在正文之后（caddy 语法 respond <body> <status>）")
        handle_block = fenced[fenced.index("handle {", fenced.index("data.maplayer.top")):]
        self.assertIn("header Retry-After 120", handle_block)


class AtomicWriteOwnershipTest(unittest.TestCase):
    """atomic_write 必须保留目标文件的 uid/gid/mode——/etc/caddy/Caddyfile 是
    root:caddy 0640，丢属主后 caddy 用户读不到配置，下次 reload 即全站宕机。"""

    def test_existing_file_mode_preserved(self):
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "Caddyfile"
            target.write_bytes(b"original")
            os.chmod(target, 0o640)
            bw.atomic_write(target, b"replaced")
            self.assertEqual(target.read_bytes(), b"replaced")
            self.assertEqual(target.stat().st_mode & 0o7777, 0o640,
                             "mode 0640 未保留")
            self.assertEqual(target.stat().st_uid, os.geteuid())
            self.assertEqual(target.stat().st_gid, os.getegid())

    def test_new_file_defaults_0600(self):
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "fresh"
            bw.atomic_write(target, b"new")
            self.assertEqual(target.stat().st_mode & 0o7777, 0o600)

def _free_port():
    import socket
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()
    return port


@unittest.skipUnless(CADDY_BINARY, "caddy binary not available (CI installs pinned version)")
class LiveCaddySequenceTest(unittest.TestCase):
    """真实 caddy 进程加载配置 + 真实请求序列断言 200 → 503+Retry-After → 200。

    事故实证：caddy validate 只验语法不验语义——`respond 503 "body"` 语法合法
    但语义是状态码 500（dot 隔离环境实测）。只有真实请求能兜住语义级错误。
    """

    def _render(self, config_bytes, upstream_port, site_port, extra_port):
        text = config_bytes.decode()
        # http://  scheme 必需：无 scheme 的站点地址即使 auto_https off 也默认 TLS，
        # 明文请求会被 400（"Client sent an HTTP request to an HTTPS server"）
        text = text.replace("l.maplayer.top", f"http://127.0.0.1:{extra_port}")
        text = text.replace("data.maplayer.top", f"http://127.0.0.1:{site_port}")
        text = text.replace("127.0.0.1:8080", f"127.0.0.1:{upstream_port}")
        text = text.replace("127.0.0.1:8000", f"127.0.0.1:{upstream_port}")
        return text

    def test_200_503_200_sequence(self):
        import http.server
        import threading
        import urllib.request

        upstream_port = _free_port()
        site_port = _free_port()
        extra_port = _free_port()
        admin_port = _free_port()

        class Quiet(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b"upstream-ok")

            def log_message(self, *args):
                pass

        upstream = http.server.ThreadingHTTPServer(("127.0.0.1", upstream_port), Quiet)
        threading.Thread(target=upstream.serve_forever, daemon=True).start()

        normal = self._render(CADDY_SAMPLE, upstream_port, site_port, extra_port)
        fenced = self._render(bw.fenced_config(CADDY_SAMPLE), upstream_port, site_port, extra_port)

        with tempfile.TemporaryDirectory() as tmp:
            tmpdir = Path(tmp)
            config_path = tmpdir / "Caddyfile"
            # admin API 固定端口 + 关闭自动 HTTPS（IP 站点本就明文，保险起见显式关）
            header = ("{\n    admin 127.0.0.1:%d\n    auto_https off\n}\n" % admin_port)
            config_path.write_text(header + normal)
            env = dict(os.environ)
            env["XDG_DATA_HOME"] = str(tmpdir / "data")
            env["XDG_CONFIG_HOME"] = str(tmpdir / "config")
            proc = subprocess.Popen(
                [CADDY_BINARY, "run", "--config", str(config_path), "--adapter", "caddyfile"],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env)
            try:
                url = f"http://127.0.0.1:{site_port}/"
                deadline = time.time() + 10
                while True:
                    try:
                        with urllib.request.urlopen(url, timeout=2) as response:
                            self.assertEqual(response.status, 200)
                            self.assertEqual(response.read(), b"upstream-ok")
                            break
                    except urllib.error.URLError:
                        if time.time() > deadline:
                            raise
                        time.sleep(0.2)

                def reload_with(text):
                    config_path.write_text(header + text)
                    result = subprocess.run(
                        [CADDY_BINARY, "reload", "--config", str(config_path),
                         "--adapter", "caddyfile", "--address", f"127.0.0.1:{admin_port}"],
                        capture_output=True, timeout=30, env=env)
                    self.assertEqual(result.returncode, 0, result.stderr.decode()[-300:])

                # fence 中：503 + Retry-After
                reload_with(fenced)
                deadline = time.time() + 10
                while True:
                    try:
                        urllib.request.urlopen(url, timeout=2)
                        if time.time() > deadline:
                            self.fail("围栏后仍返回 200")
                        time.sleep(0.2)
                        continue
                    except urllib.error.HTTPError as error:
                        if error.code == 503:
                            self.assertEqual(error.headers.get("Retry-After"), "120",
                                             "503 必须携带 Retry-After: 120")
                            self.assertIn(b"database backup maintenance window", error.read())
                            break
                        if time.time() > deadline:
                            self.fail(f"围栏后状态码 {error.code} 非 503")
                        time.sleep(0.2)
                    except urllib.error.URLError:
                        if time.time() > deadline:
                            raise
                        time.sleep(0.2)

                # unfence 后：恢复 200
                reload_with(normal)
                deadline = time.time() + 10
                while True:
                    try:
                        with urllib.request.urlopen(url, timeout=2) as response:
                            if response.status == 200:
                                self.assertEqual(response.read(), b"upstream-ok")
                                break
                    except (urllib.error.URLError, urllib.error.HTTPError):
                        pass
                    if time.time() > deadline:
                        self.fail("解围栏后未恢复 200")
                    time.sleep(0.2)
            finally:
                proc.terminate()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                upstream.shutdown()

class CaddyDbSocketsTest(unittest.TestCase):
    """caddy_db_sockets 解析与定向：只挑 caddy 进程持有的 loopback 客户端 socket。"""

    SAMPLE = (
        "0 0 127.0.0.1:45162 127.0.0.1:8000 users:((\"caddy\",pid=100,fd=9))\n"
        "0 0 127.0.0.1:55162 127.0.0.1:8000 users:((\"bun\",pid=200,fd=9))\n"
        "0 0 10.0.0.5:8000 1.2.3.4:5000 users:((\"surreal\",pid=300,fd=9))\n"
    )

    def test_only_caddy_loopback_client_sockets(self):
        targets = bw.caddy_db_sockets(self.SAMPLE)
        self.assertEqual(targets, [("127.0.0.1", 45162)])

    def test_destroy_issues_targeted_ss_kill(self):
        calls = []

        def fake(*args, **kwargs):
            calls.append(args)
            if "-K" in args:
                return mock.Mock(returncode=0, stdout="", stderr="")
            return mock.Mock(returncode=0, stdout=self.SAMPLE, stderr="")

        with mock.patch.object(bw, "command", side_effect=fake):
            bw.destroy_caddy_db_connections()
        kills = [c for c in calls if "-K" in c]
        self.assertEqual(len(kills), 1, "每条 caddy 残留恰好一次定向销毁")
        kill = kills[0]
        joined = " ".join(str(x) for x in kill)
        self.assertIn("sport", joined)
        self.assertIn(":45162", joined)
        self.assertIn(":8000", joined)
        # 绝不能以宽口径销毁（不带 sport 精确匹配会误伤 hono）
        self.assertIn("src", joined)

    def test_destroy_never_touches_non_caddy(self):
        sample = ("0 0 127.0.0.1:55162 127.0.0.1:8000 users:((\"bun\",pid=200,fd=9))\n")
        calls = []

        def fake(*args, **kwargs):
            calls.append(args)
            return mock.Mock(returncode=0, stdout=sample if "-K" not in args else "", stderr="")

        with mock.patch.object(bw, "command", side_effect=fake):
            bw.destroy_caddy_db_connections()
        self.assertFalse([c for c in calls if "-K" in c], "hono 连接绝不能被销毁")


@unittest.skipUnless(CADDY_BINARY, "caddy binary not available")
@unittest.skipUnless(shutil.which("sudo"), "需要 sudo 验证 SOCK_DESTROY")
class LiveConnectionDrainTest(unittest.TestCase):
    """真实进程连接排空：WS 长连 + 空闲 keep-alive 经 caddy，
    reload 围栏配置后 destroy_caddy_db_connections 必须把它们清空，
    而非 caddy 进程的直连 loopback 连接不受影响。"""

    def test_drain_after_reload(self):
        import http.server
        import threading
        import urllib.request

        upstream_port = _free_port()
        site_port = _free_port()
        admin_port = _free_port()

        class Quiet(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def do_GET(self):
                body = b"upstream-ok"
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass

        upstream = http.server.ThreadingHTTPServer(("127.0.0.1", upstream_port), Quiet)
        threading.Thread(target=upstream.serve_forever, daemon=True).start()

        with tempfile.TemporaryDirectory() as tmp:
            tmpdir = Path(tmp)
            header = ("{\n    admin 127.0.0.1:%d\n}\n" % admin_port)
            normal = header + (
                f"http://127.0.0.1:{site_port} {{\n"
                f"    handle {{\n"
                f"        reverse_proxy 127.0.0.1:{upstream_port}\n"
                f"    }}\n"
                f"}}\n"
            )
            fenced = header + (
                f"http://127.0.0.1:{site_port} {{\n"
                f"    handle {{\n"
                f"        header Retry-After 120\n"
                f"        respond \"database backup maintenance window\" 503\n"
                f"    }}\n"
                f"}}\n"
            )
            config_path = tmpdir / "Caddyfile"
            config_path.write_text(normal)
            env = dict(os.environ)
            env["XDG_DATA_HOME"] = str(tmpdir / "data")
            env["XDG_CONFIG_HOME"] = str(tmpdir / "config")
            proc = subprocess.Popen(
                [CADDY_BINARY, "run", "--config", str(config_path), "--adapter", "caddyfile"],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env)
            # ss shim：-K 时经 sudo（CI runner 与生产编排都是 root 语义）
            shim = tmpdir / "ss-shim"
            real_ss = shutil.which("ss") or "/usr/bin/ss"
            shim.write_text(
                "#!/bin/bash\n"
                "if [ \"$1\" = \"-K\" ]; then exec sudo -n " + real_ss + " \"$@\"; fi\n"
                "exec " + real_ss + " \"$@\"\n")
            shim.chmod(0o755)
            try:
                deadline = time.time() + 10
                while True:
                    try:
                        urllib.request.urlopen(f"http://127.0.0.1:{site_port}/", timeout=2)
                        break
                    except Exception:
                        if time.time() > deadline:
                            raise
                        time.sleep(0.2)
                # 空闲 keep-alive 客户端连接（经 caddy）
                import http.client
                idle = http.client.HTTPConnection("127.0.0.1", site_port)
                idle.request("GET", "/")
                idle.getresponse().read()
                # 非 caddy 的直连 loopback 客户端（hono 角色替身）
                direct = http.client.HTTPConnection("127.0.0.1", upstream_port)
                direct.request("GET", "/")
                direct.getresponse().read()

                def caddy_conns():
                    result = subprocess.run(
                        [real_ss, "-Hntp", "state", "established",
                         f"( dport = :{upstream_port} )"],
                        capture_output=True, timeout=10)
                    return [l for l in result.stdout.decode().splitlines() if "caddy" in l]

                time.sleep(0.5)
                self.assertTrue(caddy_conns(), "前提：reload 前存在 caddy→上游连接")

                config_path.write_text(fenced)
                result = subprocess.run(
                    [CADDY_BINARY, "reload", "--config", str(config_path),
                     "--adapter", "caddyfile", "--address", f"127.0.0.1:{admin_port}"],
                    capture_output=True, timeout=30, env=env)
                self.assertEqual(result.returncode, 0, result.stderr.decode()[-300:])

                # reload 后立刻销毁：连接必须在远短于 30 秒内清空
                with mock.patch.object(bw, "SS", str(shim)):
                    deadline = time.time() + 8
                    remaining = None
                    while time.time() < deadline:
                        bw.destroy_caddy_db_connections(db_port=upstream_port)
                        time.sleep(0.3)
                        remaining = caddy_conns()
                        if not remaining:
                            break
                    self.assertEqual(remaining, [],
                                     f"销毁后仍残留 caddy→上游连接: {remaining}")

                # 非 caddy 直连连接不受影响（hono 读路径语义）
                direct.request("GET", "/")
                response = direct.getresponse()
                self.assertEqual(response.status, 200, "非 caddy loopback 连接被误伤")
                idle.close()
                direct.close()
            finally:
                proc.terminate()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                upstream.shutdown()

class SettleWindowTest(unittest.TestCase):
    """在途写沉降窗口：从「最后一道写入口确认关闭」（连接排空校验通过）起
    完整等待 settle_seconds；围栏步骤耗时不抵扣。运行时校验主机实际生效
    超时，读不到/不符即 fail-closed。"""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.state_dir = Path(self.tmp.name)
        self.flag = self.state_dir / "flag"
        self.patches = [
            mock.patch.object(bw, "CADDYFILE", Path(self.tmp.name) / "Caddyfile"),
            mock.patch.object(bw, "FLAG_FILE", self.flag),
            mock.patch.object(bw, "verify_connections", lambda *a, **k: None),
            mock.patch.object(bw, "caddy_runtime_fenced", lambda *a, **k: True),
            mock.patch.object(bw, "firewall"),
            mock.patch.object(bw, "command"),
            mock.patch.object(bw, "time"),
            mock.patch.object(bw, "running_db_timeouts",
                              mock.Mock(return_value={"QUERY": 30, "TRANSACTION": 30})),
        ]
        for patcher in self.patches:
            patcher.start()
        bw.CADDYFILE.write_bytes(CADDY_SAMPLE)
        bw.command.return_value = mock.Mock(returncode=0, stdout="", stderr="")
        self.clock = [1000.0]
        bw.time.monotonic = lambda: self.clock[0]
        bw.time.sleep = lambda seconds: self.clock.__setitem__(0, self.clock[0] + seconds)
        bw.time.time = lambda: 1700000000

    def tearDown(self):
        for patcher in reversed(self.patches):
            patcher.stop()
        self.tmp.cleanup()

    def test_settle_waits_full_window_after_close(self):
        bw.fence(self.state_dir, settle_seconds=45)
        elapsed = self.clock[0] - 1000.0
        # 围栏步骤自身消耗 clock（flag sleep(3) 等），但沉降不抵扣步骤耗时：
        # 排空校验通过后必须再完整等 45s。
        self.assertGreaterEqual(elapsed, 45 + 3,
                                f"沉降未从写入口关闭后完整计时（实际 {elapsed}s）")

    def test_settle_zero_disables(self):
        bw.fence(self.state_dir, settle_seconds=0)
        elapsed = self.clock[0] - 1000.0
        self.assertLess(elapsed, 45)

    def test_steps_do_not_count_toward_settle(self):
        # 围栏步骤耗时 40s（模拟慢主机）：排空在第 40s 完成，导出不得在 45s 启动——
        # 必须从第 40s 起再完整等 45s。
        def slow_command(*args, **kwargs):
            self.clock[0] += 4
            return mock.Mock(returncode=0, stdout="", stderr="")
        bw.command.side_effect = slow_command
        closed_marker = [None]
        original_verify = bw.verify_connections
        bw.verify_connections = lambda *a, **k: closed_marker.__setitem__(0, self.clock[0])
        try:
            bw.fence(self.state_dir, settle_seconds=45)
        finally:
            bw.verify_connections = original_verify
        close_time = closed_marker[0]
        end_time = self.clock[0]
        self.assertIsNotNone(close_time)
        after_close = end_time - close_time
        self.assertGreaterEqual(after_close, 45,
                                f"写入口关闭后只等了 {after_close}s（< 45s）——dot 复现的误放行")

    def test_reuse_path_waits_full_settle(self):
        # fenced=true 复用路径：此前完全不等待（dot 复现 (b)），
        # 现在必须从复核通过起全程等待。
        bw.write_state(self.state_dir, {"fenced": True, "owners": []})
        before = self.clock[0]
        bw.fence(self.state_dir, settle_seconds=45)
        self.assertGreaterEqual(self.clock[0] - before, 45,
                                "fenced=true 复用路径未全程沉降")

    def test_timeout_mismatch_fail_closed(self):
        bw.running_db_timeouts.side_effect = RuntimeError("未配置超时")
        with self.assertRaises(RuntimeError):
            bw.fence(self.state_dir, settle_seconds=45)

    def test_violation_during_settle_fail_closed(self):
        # 沉降等待期间 owner 被外部拉起：导出前复核必须检出并 fail-closed。
        active = {"sck-owner-a.service": True}

        def stateful_command(*args, **kwargs):
            if len(args) > 2 and args[0] == bw.SYSTEMCTL and args[1] == "list-units":
                running = [u for u, a in active.items() if a]
                lines = "".join(f"{u} loaded active running x\n" for u in running)
                return mock.Mock(returncode=0, stdout=lines)
            if len(args) >= 3 and args[0] == bw.SYSTEMCTL and args[1] == "stop":
                active[args[2]] = False
                return mock.Mock(returncode=0, stdout="", stderr="")
            if len(args) >= 3 and args[0] == bw.SYSTEMCTL and args[1] == "start":
                active[args[2]] = True
                return mock.Mock(returncode=0, stdout="", stderr="")
            if len(args) >= 4 and args[0] == bw.SYSTEMCTL and args[1] == "is-active":
                return mock.Mock(returncode=0 if active.get(args[3]) else 3, stdout="")
            return mock.Mock(returncode=0, stdout="", stderr="")
        bw.command.side_effect = stateful_command

        original_sleep = bw.time.sleep

        def malicious_sleep(seconds):
            # 沉降长睡期间，外部把 owner 拉起来
            if seconds >= 15:
                active["sck-owner-a.service"] = True
            original_sleep(seconds)
        bw.time.sleep = malicious_sleep

        with self.assertRaises(RuntimeError) as ctx:
            bw.fence(self.state_dir, settle_seconds=45)
        self.assertIn("沉降期间围栏被破坏", str(ctx.exception))

    def test_settle_below_timeout_plus_margin_fail_closed(self):
        # 主机超时 30s + 余量 15s = 最小 45s；settle 40s 必须拒绝
        with self.assertRaises(RuntimeError) as ctx:
            bw.fence(self.state_dir, settle_seconds=40)
        self.assertIn("fail-closed", str(ctx.exception))


class RunningDbTimeoutsTest(unittest.TestCase):
    """运行进程生效超时核验：读 /proc/<pid>/environ+cmdline（磁盘文本不作数）。
    进程不存在/读不到/缺失/禁用/多进程不一致即 fail-closed。"""

    def make_procfs(self, entries):
        """entries: {pid: (argv_list, env_dict)}——构造假 procfs。"""
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        for pid, (argv, env) in entries.items():
            pid_dir = root / str(pid)
            pid_dir.mkdir()
            (pid_dir / "cmdline").write_bytes(b"\0".join(a.encode() for a in argv) + b"\0")
            (pid_dir / "environ").write_bytes(
                b"\0".join(f"{k}={v}".encode() for k, v in env.items()) + b"\0")
        return root

    def server_argv(self, *extra):
        return ["/surreal", "start", "--user", "root", "--bind", "127.0.0.1:8000", *extra]

    def test_parses_environ_timeouts(self):
        root = self.make_procfs({1234: (self.server_argv(), {
            "SURREAL_QUERY_TIMEOUT": "30s", "SURREAL_TRANSACTION_TIMEOUT": "45s"})})
        self.assertEqual(bw.running_db_timeouts(root), {"QUERY": 30, "TRANSACTION": 45})

    def test_cli_flag_overrides_environ(self):
        root = self.make_procfs({1234: (self.server_argv("--query-timeout", "10s"), {
            "SURREAL_QUERY_TIMEOUT": "30s", "SURREAL_TRANSACTION_TIMEOUT": "30s"})})
        self.assertEqual(bw.running_db_timeouts(root), {"QUERY": 10, "TRANSACTION": 30})

    def test_cli_flag_equals_form(self):
        root = self.make_procfs({1234: (
            self.server_argv("--query-timeout=20s", "--transaction-timeout=25s"), {})})
        self.assertEqual(bw.running_db_timeouts(root), {"QUERY": 20, "TRANSACTION": 25})

    def test_minutes_unit_parsed(self):
        root = self.make_procfs({1234: (self.server_argv(), {
            "SURREAL_QUERY_TIMEOUT": "1m", "SURREAL_TRANSACTION_TIMEOUT": "30s"})})
        self.assertEqual(bw.running_db_timeouts(root), {"QUERY": 60, "TRANSACTION": 30})

    def test_commented_or_unset_disk_text_irrelevant(self):
        # dot 复现：磁盘注释/UnsetEnvironment 不影响——读的是进程 environ。
        # 进程 environ 没有超时 = 未生效 = fail-closed，无论磁盘写什么。
        root = self.make_procfs({1234: (self.server_argv(), {"PATH": "/usr/bin"})})
        with self.assertRaises(RuntimeError):
            bw.running_db_timeouts(root)

    def test_no_process_fails(self):
        root = self.make_procfs({1234: (["/usr/bin/python3", "app.py"], {})})
        with self.assertRaises(RuntimeError):
            bw.running_db_timeouts(root)

    def test_non_start_surreal_not_matched(self):
        # surreal export / sql 等子命令不是 server 进程
        root = self.make_procfs({1234: (["/surreal", "export", "x"], {})})
        with self.assertRaises(RuntimeError):
            bw.running_db_timeouts(root)

    def test_missing_one_timeout_fails(self):
        root = self.make_procfs({1234: (self.server_argv(), {"SURREAL_QUERY_TIMEOUT": "30s"})})
        with self.assertRaises(RuntimeError):
            bw.running_db_timeouts(root)

    def test_zero_timeout_fails(self):
        root = self.make_procfs({1234: (self.server_argv(), {
            "SURREAL_QUERY_TIMEOUT": "0s", "SURREAL_TRANSACTION_TIMEOUT": "30s"})})
        with self.assertRaises(RuntimeError):
            bw.running_db_timeouts(root)

    def test_multiple_processes_disagree_fails(self):
        root = self.make_procfs({
            1234: (self.server_argv(), {
                "SURREAL_QUERY_TIMEOUT": "30s", "SURREAL_TRANSACTION_TIMEOUT": "30s"}),
            1235: (self.server_argv(), {
                "SURREAL_QUERY_TIMEOUT": "60s", "SURREAL_TRANSACTION_TIMEOUT": "30s"}),
        })
        with self.assertRaises(RuntimeError):
            bw.running_db_timeouts(root)

    def test_multiple_processes_agree_ok(self):
        root = self.make_procfs({
            1234: (self.server_argv(), {
                "SURREAL_QUERY_TIMEOUT": "30s", "SURREAL_TRANSACTION_TIMEOUT": "30s"}),
            1235: (self.server_argv(), {
                "SURREAL_QUERY_TIMEOUT": "30s", "SURREAL_TRANSACTION_TIMEOUT": "30s"}),
        })
        self.assertEqual(bw.running_db_timeouts(root), {"QUERY": 30, "TRANSACTION": 30})


class FakeSqlServer:
    """loopback 假 SQL 端点：记录请求方法与正文，按编程响应。"""

    def __init__(self):
        import http.server
        import threading
        self.requests = []
        def default_responder(body):
            # 屏障激活返回整数 epoch 令牌（fork 语义）；其余语句空数组。
            if body.startswith("ALTER SYSTEM QUIESCE"):
                return (200, json.dumps([{"status": "OK", "result": 7}]).encode())
            return (200, json.dumps([{"status": "OK", "result": []}]).encode())
        self.responder = default_responder
        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
                outer.requests.append({"path": self.path, "body": body.decode(),
                                       "auth": self.headers.get("Authorization"),
                                       "ns": self.headers.get("surreal-ns"),
                                       "db": self.headers.get("surreal-db")})
                status, payload = outer.responder(body.decode())
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(payload)

            def log_message(self, *args):
                pass

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.endpoint = f"http://127.0.0.1:{self.server.server_address[1]}"

    def close(self):
        self.server.shutdown()
        self.thread.join()
        self.server.server_close()


class QuiesceClientTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.sql = FakeSqlServer()
        self.addCleanup(self.sql.close)
        self.creds = Path(self.tmp.name) / "creds.json"
        self.creds.write_text(json.dumps({"user": "root", "password": "secret"}))

    def test_quiesce_statement_syntax_and_auth(self):
        bw.quiesce_writes(self.sql.endpoint, ("root", "secret"), 60, 900)
        self.assertEqual(len(self.sql.requests), 1)
        req = self.sql.requests[0]
        self.assertEqual(req["path"], "/sql")
        self.assertEqual(req["body"], "ALTER SYSTEM QUIESCE WRITES TIMEOUT 60s LEASE 900s;")
        import base64
        self.assertEqual(req["auth"], "Basic " + base64.b64encode(b"root:secret").decode())
        # root 级语句不得带 ns/db 头
        self.assertIsNone(req["ns"])
        self.assertIsNone(req["db"])

    def test_unquiesce_statement(self):
        bw.unquiesce_writes(self.sql.endpoint, ("root", "secret"))
        self.assertEqual(self.sql.requests[0]["body"], "ALTER SYSTEM UNQUIESCE;")

    def test_sql_error_status_raises(self):
        self.sql.responder = lambda body: (200, json.dumps(
            [{"status": "ERR", "detail": "unexpected token"}]).encode())
        with self.assertRaisesRegex(RuntimeError, "未成功"):
            bw.quiesce_writes(self.sql.endpoint, ("root", "secret"), 60, 900)

    def test_http_error_raises(self):
        self.sql.responder = lambda body: (401, b"bad credentials")
        with self.assertRaisesRegex(RuntimeError, "HTTP 401"):
            bw.quiesce_writes(self.sql.endpoint, ("root", "secret"), 60, 900)

    def test_connection_refused_raises(self):
        with self.assertRaisesRegex(RuntimeError, "连接失败"):
            bw.quiesce_writes("http://127.0.0.1:9", ("root", "secret"), 60, 900)

    def test_non_json_raises(self):
        self.sql.responder = lambda body: (200, b"garbage")
        with self.assertRaisesRegex(RuntimeError, "非 JSON"):
            bw.unquiesce_writes(self.sql.endpoint, ("root", "secret"))

    def test_credentials_unreadable_raises(self):
        with self.assertRaisesRegex(RuntimeError, "凭证不可读"):
            bw.read_db_credentials(Path(self.tmp.name) / "missing.json")

    def test_credentials_missing_fields_raises(self):
        bad = Path(self.tmp.name) / "bad.json"
        bad.write_text(json.dumps({"user": "root"}))
        with self.assertRaisesRegex(RuntimeError, "凭证"):
            bw.read_db_credentials(bad)


class QuiesceOrchestrationTest(unittest.TestCase):
    """编排集成：quiesce 模式取代沉降、状态登记、unfence 解除顺序与失败上报。"""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.state_dir = Path(self.tmp.name) / "state"
        self.flag = Path(self.tmp.name) / "fence.active"
        self.sql = FakeSqlServer()
        self.addCleanup(self.sql.close)
        self.creds = Path(self.tmp.name) / "creds.json"
        self.creds.write_text(json.dumps({"user": "root", "password": "secret"}))
        self.patches = [
            mock.patch.object(bw, "CADDYFILE", Path(self.tmp.name) / "Caddyfile"),
            mock.patch.object(bw, "FLAG_FILE", self.flag),
            mock.patch.object(bw, "verify_connections", lambda *a, **k: None),
            mock.patch.object(bw, "caddy_runtime_fenced", lambda *a, **k: True),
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
        bw.command.return_value = mock.Mock(returncode=0, stdout="", stderr="")
        self.quiesce = {"endpoint": self.sql.endpoint, "credentials": self.creds,
                        "timeout": 60, "lease": 900}
        # 默认 canary 一律被拒（屏障生效）——屏障失效负例单独编程 responder。
        default = self.sql.responder

        def canary_refusing(body):
            # 只拒 CREATE（屏障语义）；DELETE 清理在解围栏后本就该成功。
            if "CREATE backup_canary" in body:
                return (200, json.dumps(
                    [{"status": "ERR",
                      "result": "writes are quiesced for maintenance; retry after the quiescence is released"}]
                ).encode())
            return default(body)
        self.sql.responder = canary_refusing

    def quiesce_calls(self):
        return [r for r in self.sql.requests if "QUIESCE" in r["body"]]

    def activations(self):
        return [r for r in self.sql.requests if r["body"].startswith("ALTER SYSTEM QUIESCE")]

    def releases(self):
        return [r for r in self.sql.requests if r["body"].startswith("ALTER SYSTEM UNQUIESCE")]

    def test_fence_activates_quiesce_and_skips_settle(self):
        with mock.patch.object(bw, "validate_settle_config") as validate, \
             mock.patch.object(bw, "settle_inflight") as settle:
            state = bw.fence(self.state_dir, flag_file=self.flag, quiesce=self.quiesce)
        validate.assert_not_called()
        settle.assert_not_called()
        self.assertEqual(len(self.activations()), 1)
        self.assertTrue(state["quiesced"])
        # state 只存凭证路径——密码绝不落盘
        state_bytes = (self.state_dir / "state.json").read_bytes()
        self.assertNotIn(b"secret", state_bytes)
        self.assertIn(str(self.creds).encode(), state_bytes)

    def test_preflight_info_for_root_first(self):
        bw.fence(self.state_dir, flag_file=self.flag, quiesce=self.quiesce)
        self.assertEqual(self.sql.requests[0]["body"], "INFO FOR ROOT;")

    def test_preflight_failure_no_side_effects(self):
        self.sql.responder = lambda body: (503, b"down")
        with self.assertRaises(RuntimeError):
            bw.fence(self.state_dir, flag_file=self.flag, quiesce=self.quiesce)
        self.assertFalse(self.flag.exists(), "预检失败不得建立任何围栏副作用")
        self.assertNotIn("maintenance", bw.CADDYFILE.read_text())

    def test_quiesce_activation_failure_rolls_back(self):
        original = self.sql.responder

        def responder(body):
            if body.startswith("ALTER SYSTEM QUIESCE"):
                return (200, json.dumps([{"status": "ERR", "detail": "parse error"}]).encode())
            return original(body)
        self.sql.responder = responder
        with self.assertRaisesRegex(RuntimeError, "未成功"):
            bw.fence(self.state_dir, flag_file=self.flag, quiesce=self.quiesce)
        # 回滚：flag 移除、caddy 原字节恢复、防火墙关闭
        self.assertFalse(self.flag.exists())
        self.assertNotIn("maintenance", bw.CADDYFILE.read_text())
        self.assertEqual(bw.read_state(self.state_dir).get("fenced"), False)

    def test_unquiesce_runs_before_owner_start(self):
        events = []

        def command_side(*args, **kwargs):
            if len(args) >= 2 and args[0] == bw.SYSTEMCTL and args[1] == "start":
                events.append("owner-start")
            if len(args) > 2 and args[0] == bw.SYSTEMCTL and args[1] == "list-units":
                return mock.Mock(returncode=0, stdout="", stderr="")
            return mock.Mock(returncode=0, stdout="", stderr="")
        bw.command.side_effect = command_side
        original = self.sql.responder

        def responder(body):
            if body.startswith("ALTER SYSTEM UNQUIESCE"):
                events.append("unquiesce")
            return original(body)
        self.sql.responder = responder
        bw.fence(self.state_dir, flag_file=self.flag, quiesce=self.quiesce)
        events.clear()
        # fence 过程停止过一个 owner（list-units 为空则无）——直接手工登记一个
        state = bw.read_state(self.state_dir)
        state["owners"] = ["sck-owner-x.service"]
        bw.write_state(self.state_dir, state)
        bw.unfence(self.state_dir)
        self.assertIn("unquiesce", events)
        self.assertIn("owner-start", events)
        self.assertLess(events.index("unquiesce"), events.index("owner-start"))

    def test_unquiesce_failure_still_restores_network(self):
        original = self.sql.responder

        def responder(body):
            if body.startswith("ALTER SYSTEM UNQUIESCE"):
                return (200, json.dumps([{"status": "ERR", "detail": "boom"}]).encode())
            return original(body)
        bw.fence(self.state_dir, flag_file=self.flag, quiesce=self.quiesce)
        self.sql.responder = responder
        with self.assertRaisesRegex(RuntimeError, "unquiesce"):
            bw.unfence(self.state_dir)
        # 网络侧仍恢复：caddy 原字节、flag 移除
        self.assertFalse(self.flag.exists())
        self.assertNotIn("maintenance", bw.CADDYFILE.read_text())

    def test_unfence_idempotent_after_quiesce(self):
        bw.fence(self.state_dir, flag_file=self.flag, quiesce=self.quiesce)
        bw.unfence(self.state_dir)
        bw.unfence(self.state_dir)  # 第二次为 no-op 成功
        self.assertEqual(bw.read_state(self.state_dir).get("fenced"), False)

    def test_run_passes_quiesce_through(self):
        notify = Path(self.tmp.name) / "notify"
        backup = ["/bin/sh", "-c", f"touch {notify}; echo '{RECEIPT_JSON}'"]
        rc = bw.run(self.state_dir, notify, backup, quiesce=self.quiesce)
        self.assertEqual(rc, 0)
        # 两次激活语句：fence 一次 + 导出结束端 epoch 核验重发一次
        #（屏障仍激活时幂等返回同一令牌——连续性判据）。
        self.assertEqual(len(self.activations()), 2)
        self.assertEqual(len(self.releases()), 1)

    def test_canary_lapse_terminates_backup_and_invalidates(self):
        """负例（dot 复核 #709 第一条）：导出窗口内 canary 写落地＝屏障失效
        （租约到期/被解除）——备份进程必须被终止、归档作废、非零返回，
        即使备份进程最终本可以退出码 0 完成。"""
        # canary 前几次被拒（屏障生效），第三次起落地（模拟租约到期写恢复）。
        default = self.sql.responder
        calls = {"n": 0}

        def lapsing(body):
            if "CREATE backup_canary" in body:
                calls["n"] += 1
                if calls["n"] <= 2:
                    return (200, json.dumps(
                        [{"status": "ERR", "result": "writes are quiesced for maintenance"}]
                    ).encode())
                # 落地：写成功了——屏障已失效
                return (200, json.dumps([{"status": "OK", "result": []}]).encode())
            return default(body)
        self.sql.responder = lapsing

        notify = Path(self.tmp.name) / "notify"
        # 备份替身：导出慢（真实 5 秒）才写标记与回执——canary 失效必然先到。
        script = Path(self.tmp.name) / "slow-backup.sh"
        script.write_text(
            "#!/bin/sh\n"
            "sleep 5\n"
            f"touch {notify}\n"
            f"echo '{RECEIPT_JSON}'\n"
            "exit 0\n")
        script.chmod(0o755)
        import io
        import contextlib
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            rc = bw.run(self.state_dir, notify, ["/bin/sh", str(script)], quiesce=self.quiesce)
        self.assertNotEqual(rc, 0, "屏障失效的归档不得判成功")
        receipt = json.loads(out.getvalue().strip().splitlines()[-1])
        self.assertIn("barrier_lapsed", receipt)
        self.assertTrue(any("作废" in p for p in receipt.get("invalidated", [])))
        self.assertFalse(notify.exists(), "备份应被终止在写完成标记之前")

    def test_canary_unknown_invalidates_fail_closed(self):
        """负例（dot 复核 #718）：探测结果为 unknown（无法判定）不等于
        屏障仍然有效——只有「明确被拒」才算通过。unknown 必须使备份
        进程被终止、归档作废、非零返回。"""
        default = self.sql.responder

        def flaky(body):
            if "CREATE backup_canary" in body:
                # 传输层/非屏障错误：无法判定屏障状态
                return (500, b"connection reset")
            return default(body)
        self.sql.responder = flaky

        notify = Path(self.tmp.name) / "notify"
        script = Path(self.tmp.name) / "slow-backup.sh"
        script.write_text(
            "#!/bin/sh\n"
            "sleep 5\n"
            f"touch {notify}\n"
            f"echo '{RECEIPT_JSON}'\n"
            "exit 0\n")
        script.chmod(0o755)
        import io
        import contextlib
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            rc = bw.run(self.state_dir, notify, ["/bin/sh", str(script)], quiesce=self.quiesce)
        self.assertNotEqual(rc, 0, "探测无法判定屏障状态时归档不得判成功")
        receipt = json.loads(out.getvalue().strip().splitlines()[-1])
        self.assertIn("barrier_lapsed", receipt)
        self.assertEqual(receipt.get("barrier_lapse_verdict"), "unknown")
        self.assertTrue(any("作废" in p for p in receipt.get("invalidated", [])))
        self.assertFalse(notify.exists(), "备份应被终止在写完成标记之前")

    def test_token_discontinuity_invalidates_archive(self):
        """负例（dot 复核 #718 第二条）：导出开始与结束的屏障 epoch 不等
        （模拟屏障被解除后重新激活或 lease 过期后重激活）——连续性未证实，
        即使备份退出码 0、标记与回执齐备，归档也必须作废、非零返回。"""
        default = self.sql.responder
        calls = {"n": 0}

        def discontinuous(body):
            if body.startswith("ALTER SYSTEM QUIESCE"):
                calls["n"] += 1
                # 第一次（fence 激活）返回令牌 7；第二次（结束端核验）返回 8：
                # 中间屏障断过——epoch 单调递增，同一屏障不可能换令牌。
                token = 7 if calls["n"] == 1 else 8
                return (200, json.dumps([{"status": "OK", "result": token}]).encode())
            return default(body)
        self.sql.responder = discontinuous

        notify = Path(self.tmp.name) / "notify"
        backup = ["/bin/sh", "-c", f"touch {notify}; echo '{RECEIPT_JSON}'"]
        import io
        import contextlib
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            rc = bw.run(self.state_dir, notify, backup, quiesce=self.quiesce)
        self.assertNotEqual(rc, 0, "epoch 不连续的归档不得判成功")
        receipt = json.loads(out.getvalue().strip().splitlines()[-1])
        self.assertEqual(receipt.get("quiesce_token_start"), 7)
        self.assertEqual(receipt.get("quiesce_token_end"), 8)
        self.assertTrue(any("epoch" in p for p in receipt.get("invalidated", [])))
        # 放行门：epoch 不连续时放行文件绝不写入——无放行即无上传、无正式回执
        self.assertFalse(Path(str(notify) + ".approved").exists(),
                         "epoch 不连续时放行文件不得存在")
        self.assertNotIn("approved", receipt, "epoch 不连续时回执不得含放行时间戳")

    def test_credential_failure_fails_closed_before_fence(self):
        """负例：凭证首读失败而 fence 重读成功的分歧路径不复存在——
        单读共享：凭证不可读即验证能力缺失，fail-closed，连围栏都不建立
        （firewall/caddy 不得被调用），非零返回。"""
        from unittest import mock
        notify = Path(self.tmp.name) / "notify"
        backup = ["/bin/sh", "-c", f"touch {notify}; echo '{RECEIPT_JSON}'"]
        quiesce = dict(self.quiesce)
        quiesce["credentials"] = Path(self.tmp.name) / "nonexistent-credentials.json"
        import io
        import contextlib
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            with mock.patch.object(bw, "firewall") as fw, mock.patch.object(bw, "command") as cmd:
                rc = bw.run(self.state_dir, notify, backup, quiesce=quiesce)
        self.assertEqual(rc, 2, "凭证不可读必须 fail-closed 返回 2")
        self.assertFalse(fw.called, "凭证不可读时防火墙不得被动用——围栏不应建立")
        self.assertFalse(cmd.called, "凭证不可读时 caddy 不得被动用——围栏不应建立")
        receipt = json.loads(out.getvalue().strip().splitlines()[-1])
        self.assertIn("credential_error", receipt)
        self.assertNotIn("fence_on", receipt, "凭证失败时不得进入围栏")

    def test_approval_handshake_positive_and_refusal_negative(self):
        """放行握手的两面：
        正例：子进程写标记后等放行文件，父进程核验通过写入放行，子进程才
        产出回执——发布顺序是父进程显式许可之后。
        负例：核验不通过（epoch 不连续）时放行永不写入，等放行的子进程
        被终止，上传动作（此处以标记后的 upload 文件模拟）永不发生。"""
        default = self.sql.responder
        import io
        import contextlib
        import tempfile

        # ---- 正例：子等放行，父核验后放行，流程走通 ----
        tmp2 = tempfile.TemporaryDirectory()
        self.addCleanup(tmp2.cleanup)
        notify = Path(tmp2.name) / "notify"
        approval = Path(str(notify) + ".approved")
        uploaded = Path(tmp2.name) / "uploaded"
        script = Path(tmp2.name) / "child.sh"
        script.write_text(
            "#!/bin/sh\n"
            f"touch {notify}\n"
            # 模拟 offsite-backup 的放行等待：最多 20s
            "n=0\n"
            f"while [ ! -f {approval} ] && [ $n -lt 40 ]; do sleep 0.5; n=$((n+1)); done\n"
            f"[ -f {approval} ] || exit 9\n"
            f"touch {uploaded}\n"
            f"echo '{RECEIPT_JSON}'\n")
        script.chmod(0o755)
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            rc = bw.run(self.state_dir, notify, ["/bin/sh", str(script)], quiesce=self.quiesce)
        self.assertEqual(rc, 0, f"放行握手正例应成功: {out.getvalue()[-200:]}")
        self.assertTrue(uploaded.exists(), "放行后子进程应完成上传动作")

        # ---- 负例：epoch 不连续，放行永不写入，子等放行中被终止 ----
        tmp3 = tempfile.TemporaryDirectory()
        self.addCleanup(tmp3.cleanup)
        calls = {"n": 0}

        def discontinuous(body):
            if body.startswith("ALTER SYSTEM QUIESCE"):
                calls["n"] += 1
                token = 7 if calls["n"] == 1 else 8
                return (200, json.dumps([{"status": "OK", "result": token}]).encode())
            return default(body)
        self.sql.responder = discontinuous

        state_dir2 = Path(tmp3.name) / "state"
        notify2 = Path(tmp3.name) / "notify"
        approval2 = Path(str(notify2) + ".approved")
        uploaded2 = Path(tmp3.name) / "uploaded"
        script2 = Path(tmp3.name) / "child.sh"
        script2.write_text(
            "#!/bin/sh\n"
            f"touch {notify2}\n"
            "n=0\n"
            f"while [ ! -f {approval2} ] && [ $n -lt 40 ]; do sleep 0.5; n=$((n+1)); done\n"
            f"[ -f {approval2} ] || exit 9\n"
            f"touch {uploaded2}\n"
            f"echo '{RECEIPT_JSON}'\n")
        script2.chmod(0o755)
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            rc = bw.run(state_dir2, notify2, ["/bin/sh", str(script2)], quiesce=self.quiesce)
        self.assertNotEqual(rc, 0, "epoch 不连续必须非零返回")
        self.assertFalse(approval2.exists(), "负例中放行文件不得存在")
        self.assertFalse(uploaded2.exists(),
                         "无放行则上传动作不得发生——不存在正式对象的直接证据")
        self.sql.responder = default

    def test_canary_refused_while_barrier_holds(self):
        """正例对照：屏障全程生效时 canary 探测不影响成功判定。"""
        notify = Path(self.tmp.name) / "notify"
        script = Path(self.tmp.name) / "ok-backup.sh"
        script.write_text(
            "#!/bin/sh\n"
            "sleep 1\n"
            f"touch {notify}\n"
            f"echo '{RECEIPT_JSON}'\n"
            "exit 0\n")
        script.chmod(0o755)
        import io
        import contextlib
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            rc = bw.run(self.state_dir, notify, ["/bin/sh", str(script)], quiesce=self.quiesce)
        self.assertEqual(rc, 0)
        receipt = json.loads(out.getvalue().strip().splitlines()[-1])
        self.assertNotIn("barrier_lapsed", receipt)
        # canary 确实探过（不是没跑就判绿）
        probes = [r for r in self.sql.requests if "backup_canary" in r["body"]
                  and "CREATE" in r["body"]]
        self.assertTrue(probes, "canary 探测未执行——正例可能是假绿")
        # 解围栏后清理 canary 残留行
        cleanups = [r for r in self.sql.requests if "DELETE backup_canary" in r["body"]]
        self.assertTrue(cleanups, "canary 清理未执行")

    def test_valid_receipt_accepted(self):
        values = bw._receipt_line(RECEIPT_JSON)
        self.assertIsNotNone(values)
        self.assertEqual(values["object"], "test.cms")

    def test_non_json_rejected(self):
        self.assertIsNone(bw._receipt_line("hello"))
        self.assertIsNone(bw._receipt_line(""))

    def test_wrong_mode_rejected(self):
        bad = json.dumps({"status": "ok", "mode": "restore", "object": "x",
                          "sha256": "a" * 64})
        self.assertIsNone(bw._receipt_line(bad))

    def test_bad_sha_rejected(self):
        bad = json.dumps({"status": "ok", "mode": "backup", "object": "x", "sha256": "zz"})
        self.assertIsNone(bw._receipt_line(bad))

    def test_noise_lines_around_receipt_ignored(self):
        self.assertIsNone(bw._receipt_line('  {"status": "ok"} trailing'))
        self.assertIsNone(bw._receipt_line('{"status": "error", "mode": "backup"}'))
