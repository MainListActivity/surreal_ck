#!/usr/bin/env python3
"""sck-cf-usage-alert 单测：mock GraphQL 响应，覆盖阈值、去重、失败自告警。

运行：python3 -m pytest scripts/deploy/cf-usage-alert/sck-cf-usage-alert.test.py
或直接 python3 sck-cf-usage-alert.test.py（unittest 入口）。
"""

import io
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))
sys.path.insert(0, str(Path(__file__).parent.parent / "ops-alert"))

import importlib.machinery
import importlib.util


def load_module(name, path):
    loader = importlib.machinery.SourceFileLoader(name, str(path))
    spec = importlib.machinery.ModuleSpec(name, loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    return module


HERE = Path(__file__).parent
alert_mod = load_module("sck_cf_usage_alert", HERE / "sck-cf-usage-alert.py")


def graphql_response(script_counts, kv_reads=0, kv_writes=0, kv_dataset="kvOperationsAdaptiveGroups"):
    """按请求内容生成 GraphQL 响应的 opener 工厂。"""

    def opener(request, timeout=None):
        payload = json.loads(request.data.decode())
        query = payload["query"]
        start = payload["variables"]["start"]
        if "workersInvocationsAdaptive" in query:
            rows = [
                {"dimensions": {"scriptName": name}, "sum": {"requests": count}}
                for name, count in script_counts.items()
            ]
            data = {"viewer": {"accounts": [{"workersInvocationsAdaptive": rows}]}}
        elif kv_dataset in query:
            rows = [
                {"count": kv_writes, "dimensions": {"actionType": "write"}},
                {"count": kv_reads, "dimensions": {"actionType": "read"}},
            ]
            data = {"viewer": {"accounts": [{kv_dataset: rows}]}}
        else:
            return io.BytesIO(json.dumps({"errors": [{"message": "unknown query"}]}).encode())
        return io.BytesIO(json.dumps({"data": data}).encode())

    return opener


def failing_opener(message="auth invalid"):
    def opener(request, timeout=None):
        return io.BytesIO(json.dumps({"errors": [{"message": message}]}).encode())

    return opener


class FakeOpsModule:
    """替代 sck-ops-alert 模块：记录 send_company 调用。"""

    def __init__(self, env_present=True, fail_send=False):
        self.sent = []
        self.env_present = env_present
        self.fail_send = fail_send

    def company_config(self, env):
        return {"url": "https://company.invalid"} if self.env_present else None

    def send_company(self, config, alert, opener=None):
        if self.fail_send:
            raise RuntimeError("company unreachable")
        self.sent.append(alert)


def base_env(tmp):
    env_file = Path(tmp) / "cf.env"
    env_file.write_text(
        "CLOUDFLARE_ANALYTICS_TOKEN=test-token\nCLOUDFLARE_ACCOUNT_ID=test-account\n"
    )
    return str(env_file)


def run_main(tmp, opener, ops_module, extra_env="", argv_extra=None):
    env_file = base_env(tmp)
    if extra_env:
        Path(env_file).write_text(Path(env_file).read_text() + extra_env)
    argv = [
        "--env-file", env_file,
        "--ops-env-file", str(Path(tmp) / "ops.env"),
        "--state-dir", str(Path(tmp) / "state"),
    ] + (argv_extra or [])
    with mock.patch.object(alert_mod, "load_ops_alert_module", return_value=ops_module), \
         mock.patch.object(alert_mod.urllib.request, "urlopen", opener), \
         mock.patch.object(alert_mod, "datetime") as dt:
        # 固定时间：当天可重复
        real_datetime = __import__("datetime")
        fixed = real_datetime.datetime(2026, 12, 13, 10, 0, 0, tzinfo=real_datetime.timezone.utc)
        dt.now.return_value = fixed
        dt.side_effect = lambda *a, **kw: real_datetime.datetime(*a, **kw)
        dt.timezone = real_datetime.timezone
        dt.timedelta = real_datetime.timedelta
        # graphql() 默认用 urlopen，这里通过 opener 参数注入更直接：monkeypatch 模块级
        with mock.patch.object(alert_mod, "graphql", wraps=alert_mod.graphql) as gql:
            def patched(token, query, variables, opener_=None):
                return alert_mod_graphql_with(token, query, variables, opener)
            gql.side_effect = patched
            return alert_mod.main(argv)


def alert_mod_graphql_with(token, query, variables, opener):
    body = json.dumps({"query": query, "variables": variables}).encode()
    import urllib.request as u
    request = u.Request(alert_mod.GRAPHQL_URL, data=body, headers={"Authorization": "x"})
    with opener(request, timeout=10) as response:
        return json.loads(response.read().decode())


class ThresholdTest(unittest.TestCase):
    def test_below_threshold_no_alert(self):
        with tempfile.TemporaryDirectory() as tmp:
            ops = FakeOpsModule()
            opener = graphql_response({"surreal-ck-hono-edge": 30000})
            rc = run_main(tmp, opener, ops)
            self.assertEqual(rc, 0)
            self.assertEqual(ops.sent, [])

    def test_warn_at_60_percent(self):
        with tempfile.TemporaryDirectory() as tmp:
            ops = FakeOpsModule()
            opener = graphql_response({"surreal-ck-hono-edge": 60000})
            rc = run_main(tmp, opener, ops)
            self.assertEqual(rc, 0)
            self.assertEqual(len(ops.sent), 1)
            alert = ops.sent[0]
            self.assertEqual(alert["severity"], "warning")
            self.assertIn("workers:warning:2026-12-13", alert["key"])
            # 定位信息进 title：首要脚本与一小时增量可直观读出
            self.assertIn("surreal-ck-hono-edge", alert["title"])
            self.assertIn("1h+", alert["title"])

    def test_critical_at_85_percent(self):
        with tempfile.TemporaryDirectory() as tmp:
            ops = FakeOpsModule()
            opener = graphql_response({"surreal-ck-hono-edge": 86000})
            run_main(tmp, opener, ops)
            self.assertEqual(ops.sent[0]["severity"], "critical")
            self.assertIn("workers:critical:2026-12-13", ops.sent[0]["key"])

    def test_top5_in_title_and_detail_whitelist_shape(self):
        """title 携带前 5 名脚本紧凑表；detail 只含白名单键（count/threshold/environment）。"""
        with tempfile.TemporaryDirectory() as tmp:
            ops = FakeOpsModule()
            counts = {f"worker-{i}": 10000 + i for i in range(7)}
            opener = graphql_response(counts)
            run_main(tmp, opener, ops)
            alert = ops.sent[0]
            title = alert["title"]
            self.assertIn("worker-6", title)
            self.assertIn("worker-2", title)
            self.assertNotIn("worker-1 ", title)  # 只取前 5
            self.assertLessEqual(len(title), 200)
            detail = alert["detail"]
            self.assertEqual(set(detail.keys()), {"count", "threshold", "environment"})
            self.assertEqual(detail["count"], sum(counts.values()))
            self.assertEqual(detail["threshold"], 100000)
            self.assertEqual(detail["environment"], "production")
            self.assertIsInstance(detail["count"], int)

    def test_warn_threshold_overridable_for_drill(self):
        """生产演练：阈值调到 1% 时很低用量也触发 warn。"""
        with tempfile.TemporaryDirectory() as tmp:
            ops = FakeOpsModule()
            opener = graphql_response({"edge": 2000})
            run_main(tmp, opener, ops, extra_env="CF_USAGE_WARN_PCT=1\n")
            self.assertEqual(len(ops.sent), 1)
            self.assertEqual(ops.sent[0]["severity"], "warning")


class DedupeTest(unittest.TestCase):
    def test_same_level_once_per_day(self):
        with tempfile.TemporaryDirectory() as tmp:
            ops = FakeOpsModule()
            opener = graphql_response({"edge": 70000})
            run_main(tmp, opener, ops)
            run_main(tmp, opener, ops)
            run_main(tmp, opener, ops)
            self.assertEqual(len(ops.sent), 1)

    def test_escalation_warn_then_critical_both_sent(self):
        with tempfile.TemporaryDirectory() as tmp:
            ops = FakeOpsModule()
            run_main(tmp, graphql_response({"edge": 70000}), ops)
            run_main(tmp, graphql_response({"edge": 90000}), ops)
            severities = [a["severity"] for a in ops.sent]
            self.assertEqual(severities, ["warning", "critical"])

    def test_failed_company_send_not_marked(self):
        """投递失败不写凭据，下一轮会重试。"""
        with tempfile.TemporaryDirectory() as tmp:
            ops = FakeOpsModule(fail_send=True)
            run_main(tmp, graphql_response({"edge": 70000}), ops)
            ops2 = FakeOpsModule()
            run_main(tmp, graphql_response({"edge": 70000}), ops2)
            self.assertEqual(len(ops2.sent), 1)


class FailureTest(unittest.TestCase):
    def test_workers_query_failure_self_alerts(self):
        with tempfile.TemporaryDirectory() as tmp:
            ops = FakeOpsModule()
            rc = run_main(tmp, failing_opener(), ops)
            self.assertEqual(rc, 1)
            self.assertEqual(len(ops.sent), 1)
            alert = ops.sent[0]
            self.assertEqual(alert["severity"], "critical")
            self.assertIn("monitor-failed:2026-12-13", alert["key"])
            self.assertIn("自身故障", alert["title"])

    def test_failure_alert_not_spamming(self):
        """连续失败同一天只告警一次。"""
        with tempfile.TemporaryDirectory() as tmp:
            ops = FakeOpsModule()
            for _ in range(4):
                run_main(tmp, failing_opener(), ops)
            self.assertEqual(len(ops.sent), 1)

    def test_kv_failure_degrades_workers_still_alerts(self):
        """KV 查询失败只降级，workers 告警不受影响。"""

        def opener(request, timeout=None):
            payload = json.loads(request.data.decode())
            query = payload["query"]
            if "kvOperationsAdaptiveGroups" in query:
                return io.BytesIO(json.dumps({"errors": [{"message": "no such dataset"}]}).encode())
            rows = [{"dimensions": {"scriptName": "edge"}, "sum": {"requests": 70000}}]
            data = {"viewer": {"accounts": [{"workersInvocationsAdaptive": rows}]}}
            return io.BytesIO(json.dumps({"data": data}).encode())

        with tempfile.TemporaryDirectory() as tmp:
            ops = FakeOpsModule()
            rc = run_main(tmp, opener, ops)
            self.assertEqual(rc, 0)
            keys = [a["key"] for a in ops.sent]
            self.assertTrue(any("workers:warning" in k for k in keys))
            self.assertFalse(any("kv-writes" in k for k in keys))

    def test_kv_writes_threshold_alerts(self):
        with tempfile.TemporaryDirectory() as tmp:
            ops = FakeOpsModule()
            opener = graphql_response({"edge": 1000}, kv_writes=900)
            run_main(tmp, opener, ops)
            kv_alerts = [a for a in ops.sent if "kv-writes" in a["key"]]
            self.assertEqual(len(kv_alerts), 1)
            self.assertEqual(kv_alerts[0]["severity"], "critical")  # 900/1000 = 90%


class CompanySchemaConformanceTest(unittest.TestCase):
    """company/main ops_alert schema 对齐：source/severity/detail 白名单。"""

    def test_source_is_surreal_ck_host(self):
        with tempfile.TemporaryDirectory() as tmp:
            ops = FakeOpsModule()
            run_main(tmp, graphql_response({"edge": 70000}), ops)
            self.assertEqual(ops.sent[0]["source"], "surreal-ck-host")

    def test_severity_enum_only_warning_critical(self):
        with tempfile.TemporaryDirectory() as tmp:
            ops = FakeOpsModule()
            run_main(tmp, graphql_response({"edge": 70000}), ops)
            run_main(tmp, graphql_response({"edge": 90000}), ops)
            for alert in ops.sent:
                self.assertIn(alert["severity"], ("critical", "warning", "info"))

    def test_delivery_failure_exits_nonzero(self):
        """投递失败 unit 必须非 0 退出，timer 显示失败。"""
        with tempfile.TemporaryDirectory() as tmp:
            ops = FakeOpsModule(fail_send=True)
            rc = run_main(tmp, graphql_response({"edge": 70000}), ops)
            self.assertNotEqual(rc, 0)

    def test_delivery_success_exits_zero(self):
        with tempfile.TemporaryDirectory() as tmp:
            ops = FakeOpsModule()
            rc = run_main(tmp, graphql_response({"edge": 70000}), ops)
            self.assertEqual(rc, 0)

    def test_monitor_failure_alert_detail_whitelist(self):
        with tempfile.TemporaryDirectory() as tmp:
            ops = FakeOpsModule()
            run_main(tmp, failing_opener(), ops)
            detail = ops.sent[0]["detail"]
            self.assertIsInstance(detail, dict)
            for key in detail:
                self.assertIn(key, ("environment", "kind", "count", "threshold"))


class ConfigTest(unittest.TestCase):
    def test_missing_config_exits_zero(self):
        with tempfile.TemporaryDirectory() as tmp:
            empty_env = Path(tmp) / "cf.env"
            empty_env.write_text("")
            rc = alert_mod.main([
                "--env-file", str(empty_env),
                "--ops-env-file", str(Path(tmp) / "ops.env"),
                "--state-dir", str(Path(tmp) / "state"),
            ])
            self.assertEqual(rc, 0)

    def test_no_internal_ids_in_script(self):
        """公开仓库约束：脚本不得含真实账号/zone ID 形态。"""
        text = (HERE / "sck-cf-usage-alert.py").read_text()
        import re
        self.assertIsNone(re.search(r"[0-9a-f]{32}", text), "脚本含 32 位 hex，疑似账号/zone ID")


if __name__ == "__main__":
    unittest.main(verbosity=2)
