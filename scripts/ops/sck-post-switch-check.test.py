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

    def test_upsert_has_return_none(self):
        # dot 复审①：不带 RETURN NONE 时 fork 返回整条大记录，响应超 8MB 读取上限会被误判失败
        captured = []

        def writer(port, auth, query, namespace=None, database=None, timeout=120):
            captured.append(query)
            if "UPSERT" in query:
                return [{"status": "OK", "result": None}, {"status": "OK", "result": None}]
            if "string::len" in query:
                return [{"status": "OK", "result": [{"l": 1_000_000}]}]
            return [{"status": "OK", "result": None}]

        psc.probe_one_size(1, "Basic x", "ns", "db", 1_000_000, writer=writer)
        upsert = [q for q in captured if "UPSERT" in q][0]
        self.assertIn("RETURN NONE", upsert)

    def test_cleanup_failure_fails_with_ns_name(self):
        # dot 复审③：REMOVE NAMESPACE 失败必须判 FAIL 并打印残留 ns 名
        original = psc.probe_one_size
        psc.probe_one_size = lambda *a, **k: (
            {"outcome": "written", "length": a[4]} if a[4] <= 15_000_000
            else {"outcome": "rejected", "detail": "MutationTooLarge"})

        def bad_cleaner(port, auth, query, namespace=None, database=None, timeout=30):
            raise RuntimeError("connection reset")

        try:
            ok, lines = psc.big_value_probe(1, "Basic x", writer=fake_writer_factory([], 0)[0],
                                            cleaner=bad_cleaner)
        finally:
            psc.probe_one_size = original
        self.assertFalse(ok)
        hit = [l for l in lines if "清理 FAIL" in l]
        self.assertTrue(hit, lines)
        self.assertIn("postswitch_", hit[0])

    def test_cleanup_err_status_fails(self):
        # 清理语句返回 ERR 状态（非异常）同样判 FAIL
        original = psc.probe_one_size
        psc.probe_one_size = lambda *a, **k: (
            {"outcome": "written", "length": a[4]} if a[4] <= 15_000_000
            else {"outcome": "rejected", "detail": "MutationTooLarge"})

        def err_cleaner(port, auth, query, namespace=None, database=None, timeout=30):
            return [{"status": "ERR", "result": "ns in use"}]

        try:
            ok, lines = psc.big_value_probe(1, "Basic x", writer=fake_writer_factory([], 0)[0],
                                            cleaner=err_cleaner)
        finally:
            psc.probe_one_size = original
        self.assertFalse(ok)
        self.assertTrue(any("清理 FAIL" in l for l in lines))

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
    @staticmethod
    def proc(stdout):
        class Proc:
            returncode = 0
            stderr = ""
        Proc.stdout = stdout
        return Proc()

    def test_db_errors_aggregated_by_second(self):
        out = ("2026-12-18T21:32:52+0000 host hono[1]: [surrealdb] error connect fail\n"
               "2026-12-18T21:32:52+0000 host hono[1]: [surrealdb] error retry\n"
               "2026-12-18T21:32:53+0000 host hono[1]: [surrealdb] info fine\n"
               "2026-12-18T21:32:53+0000 host hono[1]: [quota] error fence stale\n"
               "2026-12-18T21:32:54+0000 host hono[1]: [quota] error again\n"
               "2026-12-18T21:32:55+0000 host hono[1]: [surrealdb] error tail\n")
        result = psc.collect_origin_errors("u", "ts", runner=lambda *a, **k: self.proc(out))
        self.assertEqual(result["db"]["2026-12-18T21:32:52"], 2)
        self.assertEqual(result["db"]["2026-12-18T21:32:55"], 1)
        summary = psc.summarize_seconds(result)
        self.assertIn("首秒 2026-12-18T21:32:52", summary)
        self.assertIn("末秒 2026-12-18T21:32:55", summary)
        # 52→53→54→55 连续 4 秒
        self.assertIn("最长连续 4 秒", summary)

    def test_client_4xx_excluded_from_window(self):
        # 生产实证：未登录探测 401 每隔几分钟一条，不剔除会淹没真实中断窗口
        out = ("2026-12-18T21:32:52+0000 host hono[1]: [http] client error status 401 /api/ops/mcp\n"
               "2026-12-18T21:35:00+0000 host hono[1]: [http] client error status 404 /api/meeting/roster/session\n"
               "2026-12-18T21:32:53+0000 host hono[1]: [surrealdb] error real outage\n")
        result = psc.collect_origin_errors("u", "ts", runner=lambda *a, **k: self.proc(out))
        self.assertEqual(result["client4xx"], 2)
        self.assertEqual(sum(result["db"].values()), 1)
        summary = psc.summarize_seconds(result)
        self.assertIn("4xx client error 2 行", summary)
        # 窗口只覆盖真实的 DB 错误秒，不被 21:35 的 401 拉长
        self.assertIn("末秒 2026-12-18T21:32:53", summary)

    def test_unclassified_counted_not_windowed(self):
        out = ("2026-12-18T21:32:52+0000 host hono[1]: [http] error something else\n"
               "2026-12-18T21:32:53+0000 host hono[1]: [surrealdb] error real\n")
        result = psc.collect_origin_errors("u", "ts", runner=lambda *a, **k: self.proc(out))
        self.assertEqual(result["other"], 1)
        self.assertEqual(sum(result["db"].values()), 1)

    def test_streak_breaks_on_gap(self):
        out = ("2026-12-18T21:32:52+0000 host hono[1]: [surrealdb] error a\n"
               "2026-12-18T21:32:53+0000 host hono[1]: [surrealdb] error b\n"
               "2026-12-18T21:32:59+0000 host hono[1]: [surrealdb] error c\n")
        result = psc.collect_origin_errors("u", "ts", runner=lambda *a, **k: self.proc(out))
        self.assertIn("最长连续 2 秒", psc.summarize_seconds(result))

    def test_real_switch_night_fragments(self):
        # 2026-12-18 v3 切换夜真实日志形态（ID 已去）：21:32:52–55 的中断窗口里
        # 这两类占多数，旧分类会把它们漏进「未归类」——
        # [surrealdb:query:error] 前缀带子标签；[quota] 行没有独立 error 单词，failed 才是信号
        lines = []
        # 21:32:52 起始秒：query:error 洪水（断连期间每个请求一条）
        for _ in range(20):
            lines.append("2026-12-18T21:32:52+0000 host hono[1]: [surrealdb:query:error] "
                         "{\"error\":\"You must be connected to a SurrealDB instance to run this query\"}")
        for _ in range(15):
            lines.append("2026-12-18T21:32:53+0000 host hono[1]: [surrealdb:query:error] "
                         "{\"error\":\"You must be connected to a SurrealDB instance to run this query\"}")
        # quota runtime loop：无独立 error 单词，failed + ConnectionUnavailableError 是信号
        for sec in ("53", "54"):
            lines.append(f"2026-12-18T21:32:{sec}+0000 host hono[1]: [quota] runtime loop failed; "
                         "next tick will retry {\"errorName\":\"ConnectionUnavailableError\"}")
        lines.append("2026-12-18T21:32:54+0000 host hono[1]: [surrealdb] root connection failed")
        lines.append("2026-12-18T21:32:55+0000 host hono[1]: [surrealdb] health-probe connection failed")
        lines.append("2026-12-18T21:32:55+0000 host hono[1]: [surrealdb:query:error] {\"error\":\"x\"}")
        # 噪声：401 探测 + 无关错误——不得进窗口
        lines.append("2026-12-18T21:32:53+0000 host hono[1]: [http] client error status 401 /api/ops/mcp")
        lines.append("2026-12-18T21:40:00+0000 host hono[1]: [http] client error status 401 /api/meeting/roster/session")
        lines.append("2026-12-18T21:33:30+0000 host hono[1]: [http] error unrelated noise")
        out = "\n".join(lines) + "\n"
        result = psc.collect_origin_errors("u", "ts", runner=lambda *a, **k: self.proc(out))
        # 20+15 条 query:error + 2 条 quota failed + root connection failed + health-probe + 末尾 1 条 = 40
        self.assertEqual(sum(result["db"].values()), 40)
        self.assertEqual(result["client4xx"], 2)
        self.assertEqual(result["other"], 1)
        summary = psc.summarize_seconds(result)
        self.assertIn("首秒 2026-12-18T21:32:52", summary)
        self.assertIn("末秒 2026-12-18T21:32:55", summary)
        self.assertIn("最长连续 4 秒", summary)

    def test_empty(self):
        result = {"db": psc.Counter(), "client4xx": 3, "other": 1}
        summary = psc.summarize_seconds(result)
        self.assertIn("无中断窗口", summary)
        self.assertIn("4xx client error 3 行", summary)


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

    def test_precheck_failure_never_touches_db(self):
        # dot 复审②：S1 前置失败时不得执行探针写入——writer 一次都不能被调
        class Proc:
            def __init__(self, rc=0, out=""):
                self.returncode, self.stdout, self.stderr = rc, out, ""

        def runner(cmd, **kw):
            if "verify" in cmd:
                return Proc(1, "verify failed\n")
            return Proc(0, "")

        db_calls = []

        def writer(*a, **k):
            db_calls.append(a)

        import io as _io
        opener_body = _io.BytesIO(json.dumps({"effective": True}).encode())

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
            rc = psc.main(["--env-file", str(env), "--snippet", str(snippet)],
                          deps={"runner": runner, "sql": writer,
                                "catalog_opener": lambda *a, **k: FakeResp()})
        self.assertEqual(rc, 1)
        self.assertEqual(db_calls, [], "前置失败时探针不应碰数据库")

    def test_missing_credentials_fails_fast(self):
        with tempfile.TemporaryDirectory() as td:
            env = Path(td) / "db.env"
            env.write_text("# empty\n")
            self.assertEqual(psc.main(["--env-file", str(env)]), 1)


if __name__ == "__main__":
    unittest.main()
