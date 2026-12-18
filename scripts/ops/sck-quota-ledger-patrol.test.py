#!/usr/bin/env python3
"""sck-quota-ledger-patrol 单测：异常检出、两轮确认语义、告警内容。"""

import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

spec = importlib.util.spec_from_file_location(
    "patrol", Path(__file__).resolve().parent / "sck-quota-ledger-patrol.py")
patrol = importlib.util.module_from_spec(spec)
spec.loader.exec_module(patrol)


def fake_sql_factory(databases, ledgers, fail_dbs=()):
    """构造 scan() 用的 sql 替身：按查询内容路由到预制响应。"""
    def sql(port, auth, query, namespace="main", timeout=20):
        if query == "INFO FOR NAMESPACE;":
            return [{"databases": {db: "" for db in databases}}]
        for db in databases:
            if f"`{db}`" in query:
                if db in fail_dbs:
                    raise RuntimeError("simulated query failure")
                return [ledgers[db]]
        raise AssertionError(f"意外查询: {query[:80]}")
    return sql


def ledger(state="ready", trusted=True, policy=True):
    return {"database": "d", "format_version": 1,
            "ledger": {"active_epoch": 1, "state": state, "usage_trusted": trusted},
            "policy": {"rules": []} if policy else None, "usage": {}}


class ScanTest(unittest.TestCase):
    def run_scan(self, databases, ledgers, fail_dbs=()):
        original = patrol.sql
        patrol.sql = fake_sql_factory(databases, ledgers, fail_dbs)
        try:
            return patrol.scan(8000, "Basic x")
        finally:
            patrol.sql = original

    def test_healthy_not_reported(self):
        result = self.run_scan(["a", "b"], {"a": ledger(), "b": ledger()})
        self.assertEqual(result, {})

    def test_rebuilding_detected(self):
        result = self.run_scan(["a"], {"a": ledger(state="rebuilding")})
        self.assertEqual(result["a"]["state"], "rebuilding")

    def test_untrusted_detected(self):
        result = self.run_scan(["a"], {"a": ledger(trusted=False)})
        self.assertIn("a", result)

    def test_no_quota_db_is_healthy(self):
        # 无配额库：policy null 但 ledger ready+trusted——不得误报
        result = self.run_scan(["a"], {"a": ledger(policy=False)})
        self.assertEqual(result, {})

    def test_query_failure_skipped_not_fatal(self):
        result = self.run_scan(["a", "b"], {"a": ledger(), "b": ledger(state="rebuilding")},
                               fail_dbs={"a"})
        self.assertNotIn("a", result)
        self.assertIn("b", result)


class PersistentTest(unittest.TestCase):
    def test_first_hit_not_confirmed_second_is(self):
        with tempfile.TemporaryDirectory() as temp:
            state = Path(temp) / "stuck.json"
            stuck = {"ws_x": {"state": "rebuilding", "usage_trusted": False, "policy_present": True}}
            first = patrol.persistent(stuck, state)
            self.assertEqual(first, {}, "首轮命中不得确认")
            second = patrol.persistent(stuck, state)
            self.assertIn("ws_x", second, "次轮仍命中必须确认")
            self.assertIn("first_seen", second["ws_x"])

    def test_recovery_clears_state(self):
        with tempfile.TemporaryDirectory() as temp:
            state = Path(temp) / "stuck.json"
            stuck = {"ws_x": {"state": "rebuilding", "usage_trusted": False, "policy_present": True}}
            patrol.persistent(stuck, state)
            patrol.persistent({}, state)
            again = patrol.persistent(stuck, state)
            self.assertEqual(again, {}, "恢复后再命中重新计轮——首轮不确认")


class AlertTest(unittest.TestCase):
    def test_alert_carries_recovery_statement(self):
        from datetime import datetime, timezone
        confirmed = {"ws_48347b78c83a": {"state": "rebuilding", "usage_trusted": False,
                                         "policy_present": True, "first_seen": "2026-12-18T00:00:00Z"}}
        result = list(patrol.alerts(confirmed, datetime(2026, 12, 18, 1, 0, tzinfo=timezone.utc)))
        self.assertEqual(len(result), 1)
        alert = result[0]
        self.assertEqual(alert["severity"], "warning")
        self.assertIn("USE NS", alert["detail"]["recovery"])
        self.assertIn("REBUILD QUOTA ON DATABASE", alert["detail"]["recovery"])
        self.assertIn("ws_48347b78c83a", alert["title"])
        self.assertEqual(alert["key"], "quota-ledger-stuck:ws_48347b78c83a:2026-12-18")


class DeliverTest(unittest.TestCase):
    def test_receipt_dedup(self):
        with tempfile.TemporaryDirectory() as temp:
            sent = []
            alert = {"key": "quota-ledger-stuck:ws_x:2026-12-18", "severity": "warning",
                     "title": "t", "detail": {}, "occurred_at": "x", "source": "s"}
            patrol.deliver(Path(temp), [alert], sent.append)
            patrol.deliver(Path(temp), [alert], sent.append)
            self.assertEqual(len(sent), 1, "receipt 存在不得重发")

    def test_send_failure_retried_next_round(self):
        with tempfile.TemporaryDirectory() as temp:
            alert = {"key": "k1", "severity": "warning", "title": "t",
                     "detail": {}, "occurred_at": "x", "source": "s"}

            def failing(a):
                raise OSError("simulated")

            with self.assertRaises(RuntimeError):
                patrol.deliver(Path(temp), [alert], failing)
            sent = []
            patrol.deliver(Path(temp), [alert], sent.append)
            self.assertEqual(len(sent), 1, "失败不留 receipt——下轮必须重发")


if __name__ == "__main__":
    unittest.main()
