#!/usr/bin/env python3
"""sck-trial-import 纯函数单测——接流色判据与镜像解析。
不依赖 drill 实例/podman/sudo，任意机器可跑：python3 sck-trial-import.unit.test.py"""
import argparse
import importlib.util
import json
import re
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
    """逐字节保留分句：产出拼接与原文逐字节一致——这是回放/分块不腐蚀数据的根基。
    覆盖维护者指出的四类真实损坏（--行、空行、⟨⟩ ID 单引号、反引号分号）+ 随机模糊。"""

    CASES = [
        b"CREATE a:1 SET v=1;\nCREATE a:2 SET v='x;y';\n",
        # 用例1：字符串里换行后以 -- 开头的行绝不可删
        "INSERT INTO x [{v: 'line1\n-- not a comment\nline3'}];\n".encode(),
        # 用例2：字符串里的空行绝不可删
        "INSERT INTO x [{v: 'a\n\nb'}];\n".encode(),
        # 用例3：⟨⟩ 记录 ID 里的单引号不是字符串开头
        "INSERT INTO x [{id: ⟨it's;x⟩, v: 1}];\n".encode(),
        # 用例4：反引号标识符里的分号不可切
        "DEFINE TABLE `a;b` SCHEMAFULL;\n".encode(),
        b'-- comment\nCREATE a:1 SET v=1;\nCREATE a:2 SET v="hi\\";x";\n',
        b"INSERT INTO t [{a:[1;2],b:{c:3}}];\n",
        "CREATE a:1 SET v='未闭合".encode(),
        b"-- only comment\n",
        b"CREATE x SET s='it\\'s';\nCREATE y SET n=1-2;\n",
        "-- 中文注释\nCREATE c SET v='中文;分号';\n".encode(),
        b"/* block ; comment */\nCREATE b SET v=1;\n",
    ]

    def split(self, data):
        with tempfile.NamedTemporaryFile(delete=False, suffix=".surql") as f:
            f.write(data)
            path = Path(f.name)
        try:
            return list(trial.iter_statements(path))
        finally:
            path.unlink()

    def test_rejoin_byte_identical_all_cases(self):
        for i, data in enumerate(self.CASES):
            parts = self.split(data)
            self.assertEqual(b"".join(parts), data, f"case {i} 拼接不逐字节一致")

    def test_no_split_inside_strings_or_ids(self):
        # 用例3/4 必须各自完整落在同一条里
        data = "INSERT INTO x [{id: ⟨it's;x⟩, v: 1}];\n".encode()
        parts = [p for p in self.split(data) if p.strip().rstrip(b";").strip()]
        self.assertEqual(len([p for p in parts if b"INSERT" in p]), 1)
        data = "DEFINE TABLE `a;b` SCHEMAFULL;\n".encode()
        parts = [p for p in self.split(data) if b"DEFINE" in p]
        self.assertEqual(len(parts), 1)

    def test_fuzz_rejoin_byte_identical(self):
        import random
        rng = random.Random(20261218)
        for round_no in range(200):
            pieces = []
            for _ in range(rng.randint(1, 5)):
                kind = rng.choice(["sq", "dq", "angleid", "backtick", "comment", "plain"])
                if kind == "sq":
                    inner = "".join(rng.choice("ab;-\n") for _ in range(rng.randint(0, 10)))
                    pieces.append("INSERT INTO t [{v: '%s'}];\n" % inner)
                elif kind == "dq":
                    inner = "".join(rng.choice("ab;-'") for _ in range(rng.randint(0, 8)))
                    pieces.append('INSERT INTO t [{v: "%s"}];\n' % inner)
                elif kind == "angleid":
                    inner = "".join(rng.choice("ab;'`-") for _ in range(rng.randint(1, 6)))
                    pieces.append("INSERT INTO t [{id: ⟨%s⟩, v: 1}];\n" % inner)
                elif kind == "backtick":
                    inner = "".join(rng.choice("ab;- ") for _ in range(rng.randint(1, 5)))
                    pieces.append("DEFINE TABLE `%s` SCHEMAFULL;\n" % inner)
                elif kind == "comment":
                    pieces.append("-- c;omment 'x'\n")
                else:
                    pieces.append("INSERT INTO t [{v: %d}];\n" % rng.randint(0, 99))
            doc = "".join(pieces).encode()
            parts = self.split(doc)
            self.assertEqual(b"".join(parts), doc, f"fuzz round {round_no} 不逐字节一致")

    def test_memory_bounded_on_large_file(self):
        # 大文件流式读取：峰值内存是最大单条语句级而非整份；非空白语句数准确
        with tempfile.NamedTemporaryFile(delete=False, suffix=".surql") as f:
            for n in range(2000):
                f.write(f"CREATE t:{n} SET v='{'x' * 200}';\n".encode())
            path = Path(f.name)
        try:
            count = sum(1 for s in trial.iter_statements(path, chunk_bytes=4096) if s.strip().rstrip(b";").strip())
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


class TestDecimalNormalization(unittest.TestCase):
    """小数尾随零是写法差异；其余任何字节差异都必须照样报出。"""

    def hashes(self, row):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / "x.surql"
            path.write_bytes(b"INSERT [ " + row + b" ];\n")
            return trial.export_row_hashes(path)

    def test_trailing_zeros_are_equal(self):
        for a, b in ((b"1001.0dec", b"1001dec"), (b"-1.50dec", b"-1.5dec"), (b"0.00dec", b"0dec")):
            self.assertEqual(self.hashes(b"{ d: " + a + b", id: t:1 }"),
                             self.hashes(b"{ d: " + b + b", id: t:1 }"))

    def test_real_differences_still_reported(self):
        for a, b in ((b"100dec", b"10dec"), (b"1.05dec", b"1.5dec"), (b"1.0dec", b"1.0f"),
                     (b"'1.0dec'", b"'1dec'"), (b'"it\\" 1.0dec"', b'"it\\" 1dec"'),
                     ("⟨1.0dec⟩".encode(), "⟨1dec⟩".encode()), (b"`1.0dec`", b"`1dec`")):
            self.assertNotEqual(self.hashes(b"{ d: " + a + b", id: t:1 }"),
                                self.hashes(b"{ d: " + b + b", id: t:1 }"), (a, b))


class TestSanitizeDetail(unittest.TestCase):
    """错误原文脱敏：引号内容全置换，结构保留。"""

    def test_quoted_content_redacted(self):
        out = trial.sanitize_detail("transaction failed for key 'secret-value-123' in table `users`")
        self.assertNotIn("secret-value-123", out)
        self.assertNotIn("users", out)
        self.assertIn("transaction failed", out)

    def test_grpc_error_structure_kept(self):
        out = trial.sanitize_detail("decoded message length too large: found 5727920 bytes, the limit is: 4194304 bytes")
        self.assertIn("5727920", out)
        self.assertIn("4194304", out)

    def test_truncated_at_limit(self):
        out = trial.sanitize_detail("x" * 500)
        self.assertLessEqual(len(out), 300)


class TestContainerGrpcEnvs(unittest.TestCase):
    """隔离实例必须携带生产对齐的 gRPC 上限——缺失则 >4MB 单值库不可恢复。"""

    def test_container_carries_grpc_limits(self):
        import subprocess as sp
        captured = {}

        def fake_run(cmd, **kw):
            captured["cmd"] = cmd

            class R:
                returncode = 0
                stderr = ""
            return R()

        args = type("A", (), {"instance_mem_mb": 768, "cpus": 0.5,
                              "pd_port": 24379, "image": "img"})()
        with unittest.mock.patch.object(trial.subprocess, "run", side_effect=fake_run):
            trial.container(args, "n", 19300, "pw")
        cmd = captured["cmd"]
        self.assertIn("SURREAL_TIKV_ASYNC_COMMIT=false", cmd)
        self.assertIn("SURREAL_TIKV_GRPC_MAX_DECODING_MESSAGE_SIZE=167772160", cmd)
        self.assertIn("SURREAL_TIKV_GRPC_MAX_ENCODING_MESSAGE_SIZE=16777216", cmd)
        self.assertIn("SURREAL_TIKV_MUTATION_SIZE_LIMIT=16777216", cmd)


class TestSpaceAndMemory(unittest.TestCase):
    """内存盘写满时要清场重试，并写明写满的步骤与导出大小；内存不够或换版中不运行。"""

    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.scratch = Path(self.dir.name)
        self.args = argparse.Namespace(
            scratch=self.scratch, tikv_mem_mb=1536, pd_mem_mb=256, instance_mem_mb=768, host_reserve_mb=6144,
            tikv_tmpfs_mb=5120, endpoint="http://127.0.0.1:8000", user="u", password="p", inst_password="p",
            trial_port=19300, prod_ports=[8000], skip_if_active=["backup.service"], fence_file="/nonexistent")

    def patch(self, name, **kwargs):
        patcher = unittest.mock.patch.object(trial, name, **kwargs)
        self.addCleanup(patcher.stop)
        return patcher.start()

    def test_memory_budget(self):
        self.patch("shutil").disk_usage.return_value.total = 5120 << 20
        limit = self.patch("cgroup_headroom_mb", return_value=8100)
        available = self.patch("host_available_mb", return_value=18866)
        self.assertIsNone(trial.memory_shortage(self.args))
        available.return_value = 13000
        self.assertIn("主机可用内存 13000MB", trial.memory_shortage(self.args))
        available.return_value, limit.return_value = 18866, 7000
        self.assertIn("超过服务可用上限 7000MB", trial.memory_shortage(self.args))

    def test_unit_tmpfs_fits_memory_max(self):
        unit = (HERE / "surreal-ck-trial-import.service").read_text()
        disk = int(re.search(r"size=(\d+)m", unit)[1])
        limit = int(re.search(r"^MemoryMax=(\d+)G", unit, re.M)[1]) * 1024
        self.assertLessEqual(disk + 1536 + 256 + 768, limit - 256)

    def test_bluegreen_overlap_is_busy(self):
        active = {"surrealdb-bg@blue.service"}
        self.patch("unit_active", side_effect=lambda unit: unit in active)
        self.assertIsNone(trial.busy_reason(self.args))
        active.add("surrealdb-bg@green.service")
        self.assertIn("换版", trial.busy_reason(self.args))

    def run_trial(self, export):
        workdir = self.scratch / "work"
        workdir.mkdir(exist_ok=True)
        self.patch("transfer").export_db_stable.side_effect = export
        return trial.trial_db(self.args, "main", "big", "DDL", workdir)

    def test_export_out_of_space_names_stage(self):
        self.patch("free_space_mb", return_value=0)

        def export(endpoint, auth, ns, db, ddl, raw, restore):
            raw.write_bytes(b"x" * (3 << 20))
            raise OSError(28, "No space left on device")

        result = self.run_trial(export)
        self.assertEqual((result["status"], result["stage"], result["size_mb"]), ("space-short", "导出", 3))

    def test_needs_room_for_import_and_reexport(self):
        self.patch("free_space_mb", return_value=200)

        def export(endpoint, auth, ns, db, ddl, raw, restore):
            raw.write_bytes(b"")
            restore.write_bytes(b"x" * (3 << 20))
            return {}, {}

        result = self.run_trial(export)
        self.assertEqual((result["status"], result["stage"]), ("space-short", "导入前"))
        self.assertIn("需要 272MB", result["reason"])

    def test_reexport_out_of_space_names_stage(self):
        self.patch("free_space_mb", return_value=4000)
        self.patch("wait_health", return_value=True)
        self.patch("wipe_namespaces")
        self.patch("sql_query", side_effect=lambda *a, **k: [{"result": {"namespaces": {}, "tables": {}}}])
        self.patch("upgrade").database_counts.return_value = {}
        calls = []

        def export(endpoint, auth, ns, db, ddl, raw, restore):
            calls.append(endpoint)
            if len(calls) == 2:
                raise OSError(28, "No space left on device")
            raw.write_bytes(b"")
            restore.write_bytes(b"x")
            return {}, {}

        self.patch("transfer").count_export_rows.return_value = {}
        trial.transfer.export_db_stable.side_effect = export
        workdir = self.scratch / "work"
        workdir.mkdir()
        result = trial.trial_db(self.args, "main", "big", "DDL", workdir)
        self.assertEqual((result["status"], result["stage"], result["size_mb"]), ("space-short", "核对重导出", 1))

    def run_main(self, results, *extra):
        report = self.scratch / "report.json"
        creds = self.scratch / "creds.json"
        creds.write_text('{"user": "u", "password": "p"}')
        self.patch("busy_reason", return_value=None)
        shortage = self.patch("memory_shortage", return_value=None)
        self.patch("start_tikv_cluster", return_value={"procs": [], "dir": self.scratch / "tikv"})
        self.patch("start_shared_instance")
        self.patch("wait_health", return_value=True)
        self.patch("free_space_mb", return_value=4000)
        rebuild = self.patch("rebuild_tikv")
        self.patch("sql_query", side_effect=lambda *a, **k: [{"result": {
            "namespaces": {"main": ""}, "databases": {"a": "", "big": ""}}}])
        runs = self.patch("trial_db", side_effect=lambda args, ns, db, ddl, work: {"db": f"{ns}/{db}", **results[db].pop(0)})

        def run(cmd, **kwargs):
            return subprocess.CompletedProcess(cmd, 0, "tmpfs" if cmd[0] == "stat" else "", "")

        argv = ["trial", "--endpoint", "http://127.0.0.1:8000", "--credentials", str(creds), "--scratch",
                str(self.scratch), "--image", "img", "--db-pause", "0", "--report", str(report), *extra]
        with unittest.mock.patch.object(trial.subprocess, "run", side_effect=run), \
                unittest.mock.patch.object(sys, "argv", argv), unittest.mock.patch.object(trial.atexit, "register"), \
                unittest.mock.patch.object(trial.signal, "signal"), \
                self.assertRaises(SystemExit) as stop:
            trial.main()
        return stop.exception.code, json.loads(report.read_text()), rebuild, runs, shortage

    def test_retries_once_after_clearing_leftovers(self):
        short = {"status": "space-short", "reason": "tmpfs 空间不足"}
        code, report, rebuild, _, _ = self.run_main({"a": [{"status": "ok"}], "big": [dict(short), {"status": "ok"}]})
        self.assertEqual((code, report["status"], rebuild.call_count), (0, "ok", 1))
        self.assertEqual([r["status"] for r in report["dbs"]], ["ok", "ok"])

    def test_still_short_is_reported_and_alerts(self):
        short = {"status": "space-short", "reason": "tmpfs 空间不足：导出时剩余 0MB", "stage": "导出"}
        code, report, _, runs, _ = self.run_main({"big": [dict(short), dict(short)]}, "--only", "main/big")
        self.assertEqual((code, report["space_skips"], runs.call_count), (1, ["main/big"], 2))
        self.assertEqual(report["dbs"][0]["stage"], "导出")


if __name__ == "__main__":
    unittest.main(verbosity=2)
