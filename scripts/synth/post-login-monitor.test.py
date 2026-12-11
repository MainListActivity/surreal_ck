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

    def run_check(self, state, probe_result, send_side_effect=None):
        with mock.patch.object(mon, "probe_account_expiry", return_value=probe_result), \
             mock.patch.object(mon, "send_alert", side_effect=send_side_effect) as send, \
             mock.patch.object(mon, "save_state"):
            mon.check_account_expiry(state)
        return send

    def test_unknown_accumulates_and_alerts_at_threshold(self):
        state = fresh_state()
        for round_no in range(1, mon.EXPIRY_UNKNOWN_ALERT_THRESHOLD):
            send = self.run_check(state, (None, "unknown-no-record"))
            self.assertEqual(send.call_count, 0, f"第 {round_no} 轮不应告警")
            self.assertEqual(state["expiryProbeConsecutiveUnknown"], round_no)
        send = self.run_check(state, (None, "unknown-query-failed"))
        self.assertEqual(send.call_count, 1)
        alert = send.call_args.args[0]
        self.assertEqual(alert["key"], mon.EXPIRY_PROBE_UNKNOWN_KEY)
        self.assertEqual(alert["detail"]["lastReason"], "unknown-query-failed")
        self.assertNotIn("qa-x@qa.maplayer.top", str(alert))
        self.assertTrue(state["expiryProbeUnknownAlerted"])

    def test_bad_date_counts_as_unknown(self):
        state = fresh_state()
        self.run_check(state, ("not-a-date", None))
        self.assertEqual(state["expiryProbeConsecutiveUnknown"], 1)

    def test_probe_recovery_clears_and_notifies(self):
        state = fresh_state()
        state["expiryProbeConsecutiveUnknown"] = 5
        state["expiryProbeUnknownAlerted"] = True
        future = self.future_iso()
        send = self.run_check(state, (future, None))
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
        send = self.run_check(state, (near, None))
        self.assertEqual(send.call_count, 1)
        self.assertEqual(state["accountExpiryAlertedFor"], near)
        send2 = self.run_check(state, (near, None))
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


if __name__ == "__main__":
    unittest.main()
