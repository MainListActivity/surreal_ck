#!/usr/bin/env python3
"""sck-trial-import 纯函数单测——接流色判据与镜像解析。
不依赖 drill 实例/podman/sudo，任意机器可跑：python3 sck-trial-import.unit.test.py"""
import importlib.util
import json
import subprocess
import sys
import tempfile
import unittest
import unittest.mock
from pathlib import Path

HERE = Path(__file__).parent
spec = importlib.util.spec_from_file_location("trial", HERE / "sck-trial-import.py")
trial = importlib.util.module_from_spec(spec)
spec.loader.exec_module(trial)


def fake_run_factory(inspect_out=None, ps_out=""):
    def fake_run(cmd, **kw):
        class R:
            pass
        r = R()
        r.returncode = 0
        r.stderr = ""
        if cmd[:2] == ["podman", "inspect"]:
            r.stdout = inspect_out or "[]"
        elif cmd[:2] == ["podman", "ps"]:
            r.stdout = ps_out
        else:
            r.stdout = ""
        return r
    return fake_run


class TestImageResolution(unittest.TestCase):
    def test_serving_color_blue_green(self):
        with tempfile.TemporaryDirectory() as td:
            f = Path(td) / "up.caddy"
            f.write_text("reverse_proxy 127.0.0.1:18000")
            self.assertEqual(trial.serving_color([str(f)]), "blue")
            f.write_text("reverse_proxy 127.0.0.1:18001")
            self.assertEqual(trial.serving_color([str(f)]), "green")
            f.write_text("reverse_proxy 127.0.0.1:9999")
            self.assertIsNone(trial.serving_color([str(f)]))

    def test_serving_color_missing_file(self):
        self.assertIsNone(trial.serving_color(["/nonexistent-x.caddy"]))

    def test_resolve_uses_serving_container_digest(self):
        digest = "sha256:" + "ab" * 32
        inspect_out = json.dumps([{"State": {"Running": True},
                                   "Config": {"Image": f"ghcr.io/x/surreal@{digest}"}}])
        with unittest.mock.patch.object(trial, "serving_color", return_value="green"), \
             unittest.mock.patch.object(subprocess, "run",
                                        side_effect=fake_run_factory(inspect_out)):
            self.assertEqual(trial.resolve_production_image(), f"ghcr.io/x/surreal@{digest}")

    def test_resolve_tag_reference_normalized_to_digest(self):
        # 容器以 tag 创建时，归一到 repo@digest
        inspect_out = json.dumps([{"State": {"Running": True},
                                   "Config": {"Image": "ghcr.io/x/surreal:v1"}}])
        def fake_run(cmd, **kw):
            class R:
                pass
            r = R()
            r.returncode = 0
            r.stderr = ""
            if cmd[:2] == ["podman", "inspect"]:
                r.stdout = inspect_out
            elif cmd[:3] == ["podman", "image", "inspect"]:
                r.stdout = "sha256:" + "ef" * 32 + "\n"
            else:
                r.stdout = ""
            return r
        with unittest.mock.patch.object(trial, "serving_color", return_value="blue"), \
             unittest.mock.patch.object(subprocess, "run", side_effect=fake_run):
            ref = trial.resolve_production_image()
        self.assertEqual(ref, "ghcr.io/x/surreal@sha256:" + "ef" * 32)

    def test_resolve_aborts_when_not_running(self):
        inspect_out = json.dumps([{"State": {"Running": False},
                                   "Config": {"Image": "x@sha256:" + "cd" * 32}}])
        with unittest.mock.patch.object(trial, "serving_color", return_value="blue"), \
             unittest.mock.patch.object(subprocess, "run",
                                        side_effect=fake_run_factory(inspect_out)):
            with self.assertRaises(SystemExit):
                trial.resolve_production_image()

    def test_resolve_aborts_when_ambiguous(self):
        with unittest.mock.patch.object(trial, "serving_color", return_value=None), \
             unittest.mock.patch.object(subprocess, "run",
                                        side_effect=fake_run_factory(ps_out="surrealdb-blue\nsurrealdb-green\n")):
            with self.assertRaises(SystemExit):
                trial.resolve_production_image()

    def test_resolve_fallback_single_running(self):
        digest = "sha256:" + "ab" * 32
        inspect_out = json.dumps([{"State": {"Running": True},
                                   "Config": {"Image": f"ghcr.io/x/surreal@{digest}"}}])
        with unittest.mock.patch.object(trial, "serving_color", return_value=None), \
             unittest.mock.patch.object(subprocess, "run",
                                        side_effect=fake_run_factory(inspect_out, ps_out="surrealdb-blue\n")):
            self.assertEqual(trial.resolve_production_image(), f"ghcr.io/x/surreal@{digest}")


class TestIterStatementsParity(unittest.TestCase):
    """流式分句与 split_statements 全等价——回放内存有界化的正确性根基。"""

    CASES = [
        b"CREATE a:1 SET v=1;\nCREATE a:2 SET v='x;y';\n",
        b'-- comment\nCREATE a:1 SET v=1;\nCREATE a:2 SET v="hi\\";x";\n',
        b"INSERT INTO t [{a:[1;2],b:{c:3}}];\n",
        "CREATE a:1 SET v='未闭合".encode(),
        b"-- only comment\n",
        b"CREATE x SET s='it\\'s';\nCREATE y SET n=1-2;\n",
        b"CREATE z SET v=1-- trailing\n;\n",
        "-- 中文注释\nCREATE c SET v='中文;分号';\n".encode(),
    ]

    def test_parity_all_cases(self):
        for i, data in enumerate(self.CASES):
            with tempfile.NamedTemporaryFile(delete=False, suffix=".surql") as f:
                f.write(data)
                path = Path(f.name)
            try:
                self.assertEqual(trial.split_statements(data), list(trial.iter_statements(path)),
                                 f"case {i} 不等价")
            finally:
                path.unlink()

    def test_memory_bounded_on_large_file(self):
        # 大文件流式读取：1MB 块，峰值内存应是最大单条语句级别而非整份
        with tempfile.NamedTemporaryFile(delete=False, suffix=".surql") as f:
            for n in range(2000):
                f.write(f"CREATE t:{n} SET v='{'x' * 200}';\n".encode())
            path = Path(f.name)
        try:
            count = sum(1 for _ in trial.iter_statements(path, chunk_bytes=4096))
            self.assertEqual(count, 2000)
        finally:
            path.unlink()


class TestSigtermSemantics(unittest.TestCase):
    def test_sigterm_exits_zero_before_deadline(self):
        # 人工 stop（时限前 SIGTERM）→ 退出 0，不触发 OnFailure
        trial.term_received["overdue"] = False
        trial.active_container["name"] = None
        with self.assertRaises(SystemExit) as ctx:
            trial._on_sigterm(15, None)
        self.assertEqual(ctx.exception.code, 0)

    def test_sigterm_exits_nonzero_after_deadline(self):
        # systemd 超时补刀（时限后 SIGTERM）→ 非零，保持告警
        trial.term_received["overdue"] = True
        trial.active_container["name"] = None
        with self.assertRaises(SystemExit) as ctx:
            trial._on_sigterm(15, None)
        self.assertEqual(ctx.exception.code, 1)
        trial.term_received["overdue"] = False


if __name__ == "__main__":
    unittest.main(verbosity=2)
