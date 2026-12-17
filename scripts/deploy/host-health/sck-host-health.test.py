#!/usr/bin/env python3
"""sck-host-health 单元测试：伪造采集输入覆盖每条告警/恢复/去重路径。"""

import importlib.machinery
import importlib.util
import sys
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path

MODULE_PATH = Path(__file__).with_name("sck-host-health.py")
loader = importlib.machinery.SourceFileLoader("sck_host_health", str(MODULE_PATH))
hh = importlib.util.module_from_spec(importlib.machinery.ModuleSpec("sck_host_health", loader))
loader.exec_module(hh)

NOW = datetime(2026, 12, 15, 6, 0, 0, tzinfo=timezone.utc)
NOW_TS = NOW.timestamp()

DF_OK = """Filesystem 1024-blocks Used Available Capacity Mounted on
/dev/sda1 100000000 50000000 50000000 50% /

Filesystem Inodes IUsed IFree IUse% Mounted on
/dev/sda1 1000000 400000 600000 40% /"""
DF_WARN = DF_OK.replace("50% /", "86% /")
DF_CRIT = DF_OK.replace("50% /", "95% /").replace("40% /", "93% /")

HTTP_CLEAN = '[http] {"windowSec":60,"total":100,"routes":{"GET /api/x 200":{"count":100,"avgMs":5,"maxMs":9}}}\n'
HTTP_BAD = HTTP_CLEAN + "".join(
    f'[http] {{"method":"GET","path":"/api/y","status":500,"durationMs":3}}\n' for _ in range(10))
# 10 个 5xx / 110 总数 = 9.1%


class FakeOps:
    """捕获 send_company 的假 ops 模块；company_config 恒返回配置。"""

    def __init__(self):
        self.alerts = []

    def company_config(self, env):
        return {"url": "https://ops.invalid", "key": "k", "ns": "company", "db": "main", "access": "ops_alert_writer"}

    def send_company(self, config, alert, opener):
        self.alerts.append(alert)


class Harness:
    def __init__(self, *, disk=DF_OK, units=None, tls=None, http=HTTP_CLEAN):
        self.fake_ops = FakeOps()
        self.tmp = tempfile.TemporaryDirectory()
        self.state = hh.State(Path(self.tmp.name) / "state.json")
        self.inputs = {"disk": disk,
                       "units": units if units is not None else self.healthy_units(),
                       "tls": tls if tls is not None else {},
                       "http": http}

    @staticmethod
    def healthy_units():
        return {u: {"active": "active", "restarts": 0} for u in hh.DEFAULT_UNITS}

    def run(self, now_ts=NOW_TS):
        def emit(base, severity, breached, title, detail):
            hh.evaluate(self.state, self.fake_ops, {}, base, severity, breached,
                        title, detail, "2026-12-15T06:00:00Z", now_ts)
        hh.check_disk(self.inputs["disk"], emit)
        hh.check_units(self.inputs["units"], emit)
        hh.check_tls(self.inputs["tls"], self.state, emit)
        hh.check_http5xx(self.inputs["http"], self.state, emit)
        self.state.save()
        return self.fake_ops.alerts

    def keys(self):
        return [a["key"] for a in self.fake_ops.alerts]


class DiskTest(unittest.TestCase):
    def test_ok_no_alert(self):
        self.assertEqual(Harness().run(), [])

    def test_warn_alert(self):
        keys = Harness(disk=DF_WARN).run()
        self.assertIn("host-health:disk-root:warning", [k for a in keys for k in [a["key"]]])
        alert = keys[0] if isinstance(keys[0], dict) else None

    def test_crit_alert_and_escalation(self):
        h = Harness(disk=DF_WARN)
        first = h.run()
        self.assertTrue(any(a["key"] == "host-health:disk-root:warning" for a in first))
        # 同小时内重复违约不重复告警
        h.fake_ops.alerts.clear()
        h.run(NOW_TS + 600)
        self.assertEqual(h.fake_ops.alerts, [])
        # 升级到 critical 不受去重阻塞
        h.inputs["disk"] = DF_CRIT
        h.run(NOW_TS + 700)
        keys = [a["key"] for a in h.fake_ops.alerts]
        self.assertIn("host-health:disk-root:critical", keys)
        self.assertIn("host-health:inode-root:critical", keys)

    def test_recovery_notification(self):
        h = Harness(disk=DF_CRIT)
        h.run()
        h.fake_ops.alerts.clear()
        h.inputs["disk"] = DF_OK
        h.run(NOW_TS + 600)
        keys = [a["key"] for a in h.fake_ops.alerts]
        self.assertIn("host-health:disk-root:recovered", keys)
        rec = [a for a in h.fake_ops.alerts if a["key"] == "host-health:disk-root:recovered"][0]
        self.assertEqual(rec["severity"], "info")
        # 恢复只发一次
        h.fake_ops.alerts.clear()
        h.run(NOW_TS + 700)
        self.assertEqual(h.fake_ops.alerts, [])


class UnitsTest(unittest.TestCase):
    def test_failed_unit_alerts_and_recovers(self):
        units = Harness.healthy_units()
        units["caddy.service"] = {"active": "failed", "restarts": 0}
        h = Harness(units=units)
        alerts = h.run()
        keys = [a["key"] for a in alerts]
        self.assertIn("host-health:unit-caddy-service:critical", keys)
        alert = [a for a in alerts if a["key"] == "host-health:unit-caddy-service:critical"][0]
        self.assertIn("caddy.service", alert["title"])
        self.assertIn("failed", alert["title"])
        # 恢复
        h.fake_ops.alerts.clear()
        h.inputs["units"] = Harness.healthy_units()
        h.run(NOW_TS + 600)
        self.assertIn("host-health:unit-caddy-service:recovered", [a["key"] for a in h.fake_ops.alerts])

    def test_restart_storm(self):
        units = Harness.healthy_units()
        units["tikv.service"] = {"active": "active", "restarts": 3}
        keys = [a["key"] for a in Harness(units=units).run()]
        self.assertIn("host-health:restart-tikv-service:critical", keys)
        # 恰好 2 次不告警
        units["tikv.service"]["restarts"] = 2
        self.assertNotIn("host-health:restart-tikv-service:critical",
                         [a["key"] for a in Harness(units=units).run()])

    def test_inactive_alerts(self):
        units = Harness.healthy_units()
        units["pd.service"] = {"active": "inactive", "restarts": 0}
        keys = [a["key"] for a in Harness(units=units).run()]
        self.assertIn("host-health:unit-pd-service:critical", keys)

    def test_unreadable_state_is_no_data(self):
        """active=None（D-Bus 断连/空输出）：不告警不恢复——采集故障不是违约。"""
        units = Harness.healthy_units()
        units["caddy.service"] = {"active": None, "restarts": 0}
        self.assertEqual(Harness(units=units).run(), [])

    def test_probe_unit_active_dbus_error_no_data(self):
        """systemd 249 DynamicUser 下 D-Bus 断连：stderr 报错、stdout 空、非零退出 → None。"""

        class FakeResult:
            def __init__(self, stdout="", stderr="", rc=0):
                self.stdout = stdout
                self.stderr = stderr
                self.returncode = rc

        def dbus_fail(cmd, **kw):
            return FakeResult(stdout="", stderr="Failed to retrieve unit state: "
                              "Transport endpoint is not connected", rc=1)

        def empty_no_error(cmd, **kw):
            return FakeResult(stdout="", stderr="", rc=0)

        def real_inactive(cmd, **kw):
            return FakeResult(stdout="inactive\n", stderr="", rc=3)

        def real_active(cmd, **kw):
            return FakeResult(stdout="active\n", stderr="", rc=0)

        self.assertIsNone(hh.probe_unit_active("caddy.service", run=dbus_fail))
        self.assertIsNone(hh.probe_unit_active("caddy.service", run=empty_no_error))
        # 非零退出但 stdout 有真实内容是数据：inactive 必须保留（违约要报）
        self.assertEqual(hh.probe_unit_active("x.service", run=real_inactive), "inactive")
        self.assertEqual(hh.probe_unit_active("x.service", run=real_active), "active")


class TlsTest(unittest.TestCase):
    def test_expiring_cert_alerts(self):
        tls = {"l.maplayer.top": 5.2, "www.maplayer.top": 90.0}
        keys = [a["key"] for a in Harness(tls=tls).run()]
        self.assertIn("host-health:tls-l-maplayer-top:critical", keys)
        self.assertNotIn("host-health:tls-www-maplayer-top:critical", keys)

    def test_unfetchable_no_alert_no_recovery(self):
        tls = {"l.maplayer.top": None}
        self.assertEqual(Harness(tls=tls).run(), [])

    def test_cert_recovery(self):
        h = Harness(tls={"o.maplayer.top": 3.0})
        h.run()
        h.fake_ops.alerts.clear()
        h.inputs["tls"] = {"o.maplayer.top": 60.0}
        h.run(NOW_TS + 600)
        self.assertIn("host-health:tls-o-maplayer-top:recovered", [a["key"] for a in h.fake_ops.alerts])

    def test_parse_cert_days(self):
        days = hh.parse_cert_days("Dec 20 06:00:00 2026 GMT", now=NOW)
        self.assertAlmostEqual(days, 5.0, places=3)
        self.assertAlmostEqual(hh.parse_cert_days("Dec  6 06:00:00 2026 GMT", now=NOW), -9.0, places=3)
        self.assertIsNone(hh.parse_cert_days("garbage", now=NOW))

    def test_expiring_cert_negative_days_alerts(self):
        """反例 1：证书已过期（负天数）——必须 critical，不能漏。"""
        tls = {"data.maplayer.top": {"days": -2.5, "error": None}}
        keys = [a["key"] for a in Harness(tls=tls).run()]
        self.assertIn("host-health:tls-data-maplayer-top:critical", keys)

    def test_handshake_failure_alerts_after_two_cycles(self):
        """反例 2：握手失败——首周期静默（抖动容忍），连续第二周期 warning；恢复即刻通知。"""
        tls = {"l.maplayer.top": {"days": None, "error": "handshake"}}
        h = Harness(tls=tls)
        self.assertEqual(h.run(), [])  # 第 1 周期不告警
        keys = [a["key"] for a in h.run(NOW_TS + 300)]
        self.assertIn("host-health:tls-fail-l-maplayer-top:warning", keys)
        h.fake_ops.alerts.clear()
        h.inputs["tls"] = {"l.maplayer.top": {"days": 80.0, "error": None}}
        keys = [a["key"] for a in h.run(NOW_TS + 600)]
        self.assertIn("host-health:tls-fail-l-maplayer-top:recovered", keys)

    def test_dns_failure_alerts_after_two_cycles(self):
        """反例 3：域名解析失败——同样连续 2 周期 warning；upload 子域此类情形不再静默。"""
        tls = {"upload.maplayer.top": {"days": None, "error": "dns"}}
        h = Harness(tls=tls)
        self.assertEqual(h.run(), [])
        keys = [a["key"] for a in h.run(NOW_TS + 300)]
        self.assertIn("host-health:tls-fail-upload-maplayer-top:warning", keys)

    def test_probe_cert_dns_layer(self):
        """probe 分层实证：.invalid 保留域名必解析失败——error=dns。"""
        result = hh.probe_cert("nonexistent-host.invalid")
        self.assertEqual(result["error"], "dns")
        self.assertIsNone(result["days"])

    def test_collect_failure_alerts_after_two_cycles(self):
        """≥3 主机全部取不到证书：首周期静默，连续第二周期告警；恢复后通知。"""
        tls_none = {h: None for h in ("l", "www", "o")}
        h = Harness(tls=tls_none)
        self.assertEqual(h.run(), [])
        alerts = h.run(NOW_TS + 300)
        keys = [a["key"] for a in alerts]
        self.assertIn("host-health:tls-collect:critical", keys)
        # 少于 3 个主机不触发采集告警
        self.assertEqual(Harness(tls={"l": None, "www": None}).run(), [])
        self.assertEqual(Harness(tls={"l": None, "www": None}).run(), [])
        # 采集恢复
        h.fake_ops.alerts.clear()
        h.inputs["tls"] = {"l": 60.0, "www": 60.0, "o": 60.0}
        h.run(NOW_TS + 600)
        self.assertIn("host-health:tls-collect:recovered", [a["key"] for a in h.fake_ops.alerts])

    def test_probe_cert_days_live_network(self):
        """真实握手 l.maplayer.top：openssl s_client 时代此路径永远取不到的回归。"""
        try:
            result = hh.probe_cert("l.maplayer.top")
        except Exception as exc:  # noqa: BLE001
            self.skipTest(f"无网络：{exc}")
        if result["error"] is not None or result["days"] is None:
            self.skipTest(f"网络不可达（{result['error']}），跳过")
        self.assertGreater(result["days"], 1.0)
        self.assertLess(result["days"], 400.0)


class Http5xxTest(unittest.TestCase):
    def test_first_breach_no_alert_second_alerts(self):
        h = Harness(http=HTTP_BAD)
        self.assertEqual(h.run(), [])
        alerts = h.run(NOW_TS + 300)
        keys = [a["key"] for a in alerts]
        self.assertIn("host-health:origin-5xx:critical", keys)
        alert = [a for a in alerts if a["key"] == "host-health:origin-5xx:critical"][0]
        self.assertEqual(alert["detail"]["count"], 10)
        self.assertEqual(alert["detail"]["threshold"], 110)

    def test_flap_single_period_no_alert(self):
        h = Harness(http=HTTP_BAD)
        h.run()
        h.inputs["http"] = HTTP_CLEAN
        h.run(NOW_TS + 300)
        self.assertEqual(h.fake_ops.alerts, [])
        # 第三周期又超但仍是新的一周——重新计数
        h.inputs["http"] = HTTP_BAD
        h.run(NOW_TS + 600)
        self.assertEqual(h.fake_ops.alerts, [])

    def test_recovery_after_alert(self):
        h = Harness(http=HTTP_BAD)
        h.run()
        h.run(NOW_TS + 300)
        h.fake_ops.alerts.clear()
        h.inputs["http"] = HTTP_CLEAN
        h.run(NOW_TS + 600)
        self.assertIn("host-health:origin-5xx:recovered", [a["key"] for a in h.fake_ops.alerts])

    def test_parse_journal_mixed(self):
        text = (HTTP_CLEAN +
                '[http] {"method":"GET","path":"/x","status":404,"durationMs":1}\n' +
                '[http] {"method":"GET","path":"/x","status":502,"durationMs":1}\n' +
                "噪音行不含标记\n" +
                '[http] 不是json\n')
        errors, total = hh.parse_http_journal(text)
        self.assertEqual(errors, 1)
        self.assertEqual(total, 102)


class DedupTest(unittest.TestCase):
    def test_one_hour_dedup_window(self):
        h = Harness(disk=DF_CRIT)
        h.run()
        count1 = len(h.fake_ops.alerts)
        h.run(NOW_TS + 1800)
        self.assertEqual(len(h.fake_ops.alerts), count1)
        # 一小时后允许重发
        h.run(NOW_TS + 3700)
        self.assertGreater(len(h.fake_ops.alerts), count1)

    def test_state_persists_across_instances(self):
        h = Harness(disk=DF_CRIT)
        h.run()
        # 重新加载 state（模拟下一个 timer 周期的新进程）
        h2 = Harness(disk=DF_CRIT)
        h2.state = hh.State(Path(h.tmp.name) / "state.json")
        h2.tmp = h.tmp
        h2.run(NOW_TS + 300)
        self.assertEqual(h2.fake_ops.alerts, [])


class MainFlowTest(unittest.TestCase):
    def test_main_with_injected_collectors(self):
        with tempfile.TemporaryDirectory() as tmp:
            units = Harness.healthy_units()
            units["surrealdb.service"] = {"active": "failed", "restarts": 0}
            collectors = {
                "disk": lambda: DF_OK,
                "units": lambda: units,
                "tls": lambda: {},
                "http": lambda: HTTP_CLEAN,
            }
            rc = hh.main(["--state-dir", tmp, "--ops-env-file", "/nonexistent",
                          "--ops-alert-bin", str(Path(__file__).parent.parent / "ops-alert" / "sck-ops-alert.py")],
                         collectors=collectors, now=NOW)
            self.assertEqual(rc, 0)


if __name__ == "__main__":
    unittest.main()
