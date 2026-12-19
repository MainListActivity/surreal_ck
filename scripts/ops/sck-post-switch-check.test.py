#!/usr/bin/env python3
"""sck-post-switch-check 单测：大值表达式构造、探针判定、错误聚合、主流程注入。"""

import importlib.util
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location(
    "psc", Path(__file__).resolve().parent / "sck-post-switch-check.py")
psc = importlib.util.module_from_spec(spec)
spec.loader.exec_module(psc)


class ExprTest(unittest.TestCase):
    def test_exact_megabytes(self):
        self.assertEqual(psc.big_value_expr(3_000_000), "$c + $c + $c")

    def test_remainder_uses_repeat(self):
        expr = psc.big_value_expr(2_500_000)
        self.assertEqual(expr, "$c + $c + string::repeat('x', 500000)")

    def test_sub_megabyte(self):
        self.assertEqual(psc.big_value_expr(700_000), "string::repeat('x', 700000)")


def fake_writer_factory(write_statuses, readback_len):
    """write_statuses: 按尺寸顺序的 'OK'|'ERR:too large' 列表。"""
    calls = []

    def writer(port, auth, query, namespace=None, database=None, timeout=120):
        calls.append(query)
        if query.startswith("DEFINE NAMESPACE") or query.startswith("REMOVE"):
            return [{"status": "OK", "result": None}]
        if "UPSERT" in query:
            status = write_statuses[len([c for c in calls if "UPSERT" in c]) - 1]
            if status == "OK":
                return [{"status": "OK", "result": None}, {"status": "OK", "result": []}]
            return [{"status": "OK", "result": None}, {"status": "ERR", "result": status}]
        if "string::len" in query:
            return [{"status": "OK", "result": [{"l": readback_len}]}]
        raise AssertionError(f"意外查询: {query[:60]}")

    return writer, calls


class ProbeTest(unittest.TestCase):
    def run_probe(self, write_statuses, readback_len=15_000_000):
        writer, calls = fake_writer_factory(write_statuses, readback_len)
        return psc.big_value_probe(1, "Basic x", writer=writer), calls

    def test_all_pass(self):
        # 1/9/15 写成功，17 被拒且错误含 too large
        writer, _ = fake_writer_factory(["OK", "OK", "OK", "ERR: MutationTooLarge: 17000000 exceeds 16777216"], 0)
        sizes_seen = []

        original_probe_one = psc.probe_one_size

        def spy(port, auth, ns, db, size, writer):
            sizes_seen.append(size)
            # 读回长度按请求尺寸返回，模拟逐字节一致
            if size <= 15_000_000:
                return {"outcome": "written", "length": size}
            return {"outcome": "rejected", "detail": "MutationTooLarge: 17000000 > 16777216"}

        psc.probe_one_size = spy
        try:
            ok, lines = psc.big_value_probe(1, "Basic x", writer=writer)
        finally:
            psc.probe_one_size = original_probe_one
        self.assertTrue(ok, lines)
        self.assertEqual(sizes_seen, [1_000_000, 9_000_000, 15_000_000, 17_000_000])
        self.assertTrue(any("17MB 被预检拒绝 PASS" in l for l in lines))

    def test_write_failure_fails(self):
        original = psc.probe_one_size

        def spy(port, auth, ns, db, size, writer):
            if size == 9_000_000:
                return {"outcome": "rejected", "detail": "quota_ledger_unavailable"}
            if size <= 15_000_000:
                return {"outcome": "written", "length": size}
            return {"outcome": "rejected", "detail": "MutationTooLarge"}

        psc.probe_one_size = spy
        try:
            ok, lines = psc.big_value_probe(1, "Basic x", writer=fake_writer_factory([], 0)[0])
        finally:
            psc.probe_one_size = original
        self.assertFalse(ok)
        self.assertTrue(any("9MB FAIL" in l for l in lines))

    def test_oversize_accepted_is_fail(self):
        # 17MB 竟然写进去了——预检失效，必须 FAIL
        original = psc.probe_one_size
        psc.probe_one_size = lambda *a, **k: {"outcome": "written", "length": a[4]}
        try:
            ok, lines = psc.big_value_probe(1, "Basic x", writer=fake_writer_factory([], 0)[0])
        finally:
            psc.probe_one_size = original
        self.assertFalse(ok)
        self.assertTrue(any("17MB FAIL" in l for l in lines))

    def test_namespace_cleaned_up(self):
        writer, calls = fake_writer_factory([], 0)
        original = psc.probe_one_size
        psc.probe_one_size = lambda *a, **k: {"outcome": "written", "length": a[4]}
        try:
            psc.big_value_probe(1, "Basic x", writer=writer)
        finally:
            psc.probe_one_size = original
        self.assertTrue(any(c.startswith("REMOVE NAMESPACE") for c in calls))
        # root 带 surreal-ns 不自动建库——必须显式 DEFINE DATABASE
        self.assertTrue(any("DEFINE DATABASE" in c for c in calls))


class ErrorAggTest(unittest.TestCase):
    def test_counter_by_second(self):
        class Proc:
            returncode = 0
            stdout = ("2026-12-18T21:32:52+0000 host hono[1]: error connect fail\n"
                      "2026-12-18T21:32:52+0000 host hono[1]: error retry\n"
                      "2026-12-18T21:32:53+0000 host hono[1]: info fine\n"
                      "2026-12-18T21:32:55+0000 host hono[1]: error again\n")
            stderr = ""

        counter = psc.collect_origin_errors("u", "ts", runner=lambda *a, **k: Proc())
        self.assertEqual(counter["2026-12-18T21:32:52"], 2)
        self.assertEqual(counter["2026-12-18T21:32:55"], 1)
        summary = psc.summarize_seconds(counter)
        self.assertIn("首秒 2026-12-18T21:32:52", summary)
        self.assertIn("末秒 2026-12-18T21:32:55", summary)

    def test_empty(self):
        self.assertEqual(psc.summarize_seconds({}), "无 error 行")


class SnippetTest(unittest.TestCase):
    def test_active_port(self):
        with tempfile.NamedTemporaryFile("w", delete=False) as f:
            f.write("reverse_proxy 127.0.0.1:18000\n")
            path = f.name
        self.assertEqual(psc.active_color_port(path), 18000)

    def test_unknown_raises(self):
        with tempfile.NamedTemporaryFile("w", delete=False) as f:
            f.write("reverse_proxy 10.0.0.1:9999\n")
            path = f.name
        self.assertRaises(RuntimeError, psc.active_color_port, path)


class MainTest(unittest.TestCase):
    def test_full_pass_and_fail_aggregation(self):
        class Proc:
            def __init__(self, rc=0, out=""):
                self.returncode, self.stdout, self.stderr = rc, out, ""

        def runner(cmd, **kw):
            if "verify" in cmd:
                return Proc(0, "verify ok\n")
            return Proc(0, "")

        original_probe = psc.big_value_probe
        psc.big_value_probe = lambda *a, **k: (True, ["ok"])
        opener_body = io.BytesIO(json.dumps({"effective": True}).encode())

        class FakeResp:
            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

            def read(self):
                return opener_body.getvalue()

        with tempfile.TemporaryDirectory() as td:
            env = Path(td) / "db.env"
            env.write_text("SURREAL_USER=u\nSURREAL_PASS=p\n")
            snippet = Path(td) / "snip.caddy"
            snippet.write_text("reverse_proxy 127.0.0.1:18001\n")
            try:
                rc = psc.main(["--env-file", str(env), "--snippet", str(snippet), "--sizes", "1,9,15,17"],
                              deps={"runner": runner, "catalog_opener": lambda *a, **k: FakeResp()})
                self.assertEqual(rc, 0)
            finally:
                psc.big_value_probe = original_probe

    def test_missing_credentials_fails_fast(self):
        with tempfile.TemporaryDirectory() as td:
            env = Path(td) / "db.env"
            env.write_text("# empty\n")
            self.assertEqual(psc.main(["--env-file", str(env)]), 1)


if __name__ == "__main__":
    unittest.main()
