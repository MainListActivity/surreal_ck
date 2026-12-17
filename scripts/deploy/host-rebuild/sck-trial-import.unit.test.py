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


if __name__ == "__main__":
    unittest.main(verbosity=2)
