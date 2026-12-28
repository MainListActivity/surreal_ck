"""post-login-monitor 到期预警状态机单测（dot 复核口径 2026-12-11）：
- 查询失败/无记录/多记录/超时/坏日期全部归 unknown，连续 unknown 到阈值告警
- 恢复通知投递失败不清去重/告警状态（下轮重发）
- 到期预警去重按 expires_at，同一时刻不重开单
"""
import importlib.util
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).parent
spec = importlib.util.spec_from_file_location("post_login_monitor", HERE / "post-login-monitor.py")
mon = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = mon
spec.loader.exec_module(mon)

FUTURE = "2027-06-01T00:00:00.000Z"
NEAR = "2026-12-20T00:00:00.000Z"  # 阈值内（<10 天相对于 NOW 之后）——用动态值替代见下


def fresh_state():
    return {
        "consecutiveFailures": 0,
        "incidentOpen": False,
        "incidentDelivered": False,
        "incidentStartedAt": None,
        "consecutiveNotEnabled": 0,
        "notEnabledAlerted": False,
        "accountExpiryAlertedFor": None,
        "expiryProbeConsecutiveUnknown": 0,
        "expiryProbeUnknownAlerted": False,
    }


class ExpiryProbeStateTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        mon.STATE_DIR = Path(self.tmp.name)
        mon.STATE_FILE = Path(self.tmp.name) / "state.json"
        self.env_patch = mock.patch.dict(os.environ, {"QA_LOGIN_EMAIL": "qa-x@qa.maplayer.top"})
        self.env_patch.start()
        self.addCleanup(self.env_patch.stop)

    def run_check(self, state, probe_result, send_side_effect=None, renewal_result=(None, "not-protected")):
        with mock.patch.object(mon, "probe_account_expiry", return_value=probe_result), \
             mock.patch.object(mon, "renew_account_expiry", return_value=renewal_result) as renew, \
             mock.patch.object(mon, "send_alert", side_effect=send_side_effect) as send, \
             mock.patch.object(mon, "save_state"):
            mon.check_account_expiry(state)
        return send, renew

    def test_unknown_accumulates_and_alerts_at_threshold(self):
        state = fresh_state()
        for round_no in range(1, mon.EXPIRY_UNKNOWN_ALERT_THRESHOLD):
            send, _ = self.run_check(state, (None, "no-record"))
            self.assertEqual(send.call_count, 0, f"第 {round_no} 轮不应告警")
            self.assertEqual(state["expiryProbeConsecutiveUnknown"], round_no)
        send, _ = self.run_check(state, (None, "query-failed"))
        self.assertEqual(send.call_count, 1)
        alert = send.call_args.args[0]
        self.assertEqual(alert["key"], mon.EXPIRY_PROBE_UNKNOWN_KEY)
        self.assertEqual(alert["detail"]["lastReason"], "query-failed")
        self.assertNotIn("qa-x@qa.maplayer.top", str(alert))
        self.assertTrue(state["expiryProbeUnknownAlerted"])

    def test_bad_date_counts_as_unknown(self):
        state = fresh_state()
        self.run_check(state, ("not-a-date", None))
        self.assertEqual(state["expiryProbeConsecutiveUnknown"], 1)

    def test_naive_datetime_counts_as_unknown(self):
        # dot 口径：无时区时间归 unknown——naive 与 aware 相减会崩，必须前置拦截。
        state = fresh_state()
        self.run_check(state, ("2027-01-10T09:26:20.000", None))
        self.assertEqual(state["expiryProbeConsecutiveUnknown"], 1)

    def test_non_enum_reason_collapses_before_public_log(self):
        # dot 口径：reason 映射固定枚举后才进公开日志——异常原文不得流入告警。
        state = fresh_state()
        state["expiryProbeConsecutiveUnknown"] = mon.EXPIRY_UNKNOWN_ALERT_THRESHOLD - 1
        evil = "query-failed'; DROP TABLE user; -- real-secret-detail"
        send, _ = self.run_check(state, (None, evil))
        alert = send.call_args.args[0]
        self.assertEqual(alert["detail"]["lastReason"], "non-enum-reason")
        self.assertNotIn("DROP", str(alert))
        self.assertNotIn("secret", str(alert))

    def test_helper_reasons_all_in_enum(self):
        # helper 输出契约：所有 unknown() 类别词必须在监控侧固定枚举内。
        import re
        helper_src = Path("scripts/deploy/synth-monitor/sck-test-subject-expiry").read_text(encoding="utf-8")
        reasons = set(re.findall(r'unknown\("([a-z-]+)"\)', helper_src))
        self.assertTrue(reasons, "helper 应有 unknown 类别词")
        self.assertEqual(reasons - mon.EXPIRY_PROBE_REASON_ENUM, set(),
                         f"helper 类别词溢出枚举: {reasons - mon.EXPIRY_PROBE_REASON_ENUM}")

    def test_probe_recovery_clears_and_notifies(self):
        state = fresh_state()
        state["expiryProbeConsecutiveUnknown"] = 5
        state["expiryProbeUnknownAlerted"] = True
        future = self.future_iso()
        send, _ = self.run_check(state, (future, None))
        recovery_calls = [c for c in send.call_args_list if c.args[0]["key"] == mon.EXPIRY_PROBE_UNKNOWN_KEY]
        self.assertEqual(len(recovery_calls), 1)
        self.assertEqual(state["expiryProbeConsecutiveUnknown"], 0)
        self.assertFalse(state["expiryProbeUnknownAlerted"])

    def test_probe_recovery_delivery_failure_keeps_alert_state(self):
        state = fresh_state()
        state["expiryProbeUnknownAlerted"] = True
        state["expiryProbeConsecutiveUnknown"] = 3
        future = self.future_iso()
        self.run_check(state, (future, None), send_side_effect=RuntimeError("boom"))
        # 投递失败——告警状态保留，下轮重发
        self.assertTrue(state["expiryProbeUnknownAlerted"])

    def future_iso(self):
        import datetime as dt
        return (dt.datetime.now(dt.timezone.utc) + dt.timedelta(days=30)).strftime("%Y-%m-%dT%H:%M:%S.000Z")

    def near_iso(self):
        import datetime as dt
        return (dt.datetime.now(dt.timezone.utc) + dt.timedelta(days=5)).strftime("%Y-%m-%dT%H:%M:%S.000Z")

    def test_expiry_alert_dedupes_per_expires_at(self):
        state = fresh_state()
        near = self.near_iso()
        send, _ = self.run_check(state, (near, None))
        self.assertEqual(send.call_count, 1)
        self.assertEqual(state["accountExpiryAlertedFor"], near)
        send2, _ = self.run_check(state, (near, None))
        self.assertEqual(send2.call_count, 0, "同一 expires_at 不得重复开单")

    def test_expiry_recovery_delivery_failure_keeps_dedupe(self):
        state = fresh_state()
        near = self.near_iso()
        state["accountExpiryAlertedFor"] = near
        far_future = self.future_iso()
        # 续期后 remaining 超过阈值——走恢复路径，投递失败不得清去重。
        with mock.patch.object(mon, "probe_account_expiry", return_value=(far_future, None)), \
             mock.patch.object(mon, "send_alert", side_effect=RuntimeError("boom")), \
             mock.patch.object(mon, "save_state"):
            mon.check_account_expiry(state)
        self.assertEqual(state["accountExpiryAlertedFor"], near, "恢复投递失败不得清去重状态")

    def test_near_expiry_successful_autorenew_suppresses_alert(self):
        state = fresh_state()
        send, renew = self.run_check(
            state,
            (self.near_iso(), None),
            renewal_result=(self.future_iso(), None),
        )
        self.assertEqual(renew.call_count, 1)
        self.assertEqual(send.call_count, 0)
        self.assertIsNone(state["accountExpiryAlertedFor"])

    def test_near_expiry_failed_autorenew_still_alerts_once(self):
        state = fresh_state()
        send, renew = self.run_check(
            state,
            (self.near_iso(), None),
            renewal_result=(None, "not-protected"),
        )
        self.assertEqual(renew.call_count, 1)
        self.assertEqual(send.call_count, 1)
        alert = send.call_args.args[0]
        self.assertEqual(alert["key"], mon.ACCOUNT_EXPIRY_KEY)
        self.assertNotIn("qa-x@qa.maplayer.top", str(alert))

    def test_far_expiry_does_not_call_autorenew(self):
        state = fresh_state()
        send, renew = self.run_check(state, (self.future_iso(), None))
        self.assertEqual(renew.call_count, 0)
        self.assertEqual(send.call_count, 0)


class ProdQaWatchTests(unittest.TestCase):
    NOW = mon.dt.datetime(2026, 12, 25, 18, tzinfo=mon.dt.timezone.utc)

    @staticmethod
    def qa_run(started, conclusion="success", status="completed"):
        return {"run_started_at": started, "status": status,
                "conclusion": conclusion if status == "completed" else None}

    def problem(self, *runs):
        return mon.prod_qa_problem(list(runs), self.NOW)

    def check(self, state, runs, send_error=None):
        fetch = {"side_effect": runs} if isinstance(runs, Exception) else {"return_value": runs}
        with mock.patch.object(mon, "fetch_prod_qa_runs", **fetch), \
             mock.patch.object(mon, "send_alert", side_effect=send_error) as send, \
             mock.patch.object(mon, "save_state") as save:
            mon.check_prod_qa(state)
        self.assertTrue(save.called)
        return [call.args[0] for call in send.call_args_list]

    def test_classifies_runs(self):
        ok, bad = self.qa_run("2026-12-24T18:00:00Z"), self.qa_run("2026-12-25T16:35:08Z", "failure")
        self.assertIsNone(self.problem(ok))
        self.assertEqual(self.problem(bad, ok), "failed")
        self.assertEqual(self.problem(self.qa_run("2026-12-25T17:00:00Z", "cancelled"), ok), "failed")
        # 失败后又成功即恢复；返回顺序不影响判断（重跑旧运行时 API 仍按创建时间排）。
        self.assertIsNone(self.problem(self.qa_run("2026-12-23T00:00:00Z", "failure"), ok))
        self.assertIsNone(self.problem(self.qa_run("2026-12-25T17:00:00Z", status="in_progress"), ok))
        self.assertEqual(self.problem(self.qa_run("2026-12-25T14:00:00Z", status="waiting"), ok), "stuck")
        self.assertEqual(self.problem(self.qa_run("2026-12-17T00:00:00Z")), "stale")
        self.assertEqual(self.problem(), "stale")

    def test_alert_once_then_recover(self):
        state = fresh_state()
        bad = [self.qa_run(mon.iso_now(), "failure")]
        sent = self.check(state, bad)
        self.assertEqual([(a["key"], a["title"]) for a in sent],
                         [("prod-qa:acceptance", "线上验收最近一次运行失败")])
        self.assertEqual(self.check(state, bad), [])
        self.assertEqual(self.check(state, [self.qa_run(mon.iso_now())])[0]["title"],
                         "线上验收最近一次运行失败——已恢复")
        self.assertIsNone(state["prodQaAlerted"])

    def test_delivery_failure_retries(self):
        state = fresh_state()
        bad = [self.qa_run(mon.iso_now(), "failure")]
        self.assertEqual(len(self.check(state, bad, RuntimeError("down"))), 1)
        self.assertEqual(len(self.check(state, bad)), 1)

    def test_unreadable_status_alerts_on_third_round(self):
        state = fresh_state()
        for expected in (0, 0, 1, 0):
            self.assertEqual(len(self.check(state, OSError("rate limited"))), expected)
        self.assertEqual(state["prodQaAlerted"], "unknown")


class PortalExpiry(unittest.TestCase):
    def run_probe(self, days, renewed=30, confirmed=30):
        now = mon.dt.datetime.now(mon.dt.timezone.utc)
        def result(d):
            if d is None:
                return None, "not-protected"
            return (now + mon.dt.timedelta(days=d)).isoformat(), None
        with mock.patch.dict(os.environ, {"QA_PORTAL_EMAIL": "qa-portal-test@qa.maplayer.top"}), \
             mock.patch.object(mon, "probe_account_expiry", side_effect=[result(days), result(confirmed)]) as probe, \
             mock.patch.object(mon, "renew_account_expiry", return_value=result(renewed)) as renew:
            return mon.portal_expiry(), probe.call_count, renew.call_count

    def test_failure_notifies_company(self):
        with mock.patch.object(sys, "argv", ["monitor", "--portal-expiry"]), \
             mock.patch.object(mon, "portal_expiry", return_value=1), \
             mock.patch.object(mon, "send_alert") as send:
            self.assertEqual(mon.main(), 1)
            send.assert_called_once()
            self.assertEqual(send.call_args.args[0]["key"], "prod-qa:portal-expiry")

    def test_renew_then_independent_read(self):
        self.assertEqual(self.run_probe(1), (0, 2, 1))
        self.assertEqual(self.run_probe(10), (0, 1, 0))

    def test_stop_on_unknown_unprotected_or_stale(self):
        self.assertEqual(self.run_probe(None), (1, 1, 0))
        self.assertEqual(self.run_probe(1, None), (1, 1, 1))
        self.assertEqual(self.run_probe(1, 30, 1), (1, 2, 1))
        self.assertEqual(self.run_probe(1, 30, None), (1, 2, 1))


if __name__ == "__main__":
    unittest.main()
