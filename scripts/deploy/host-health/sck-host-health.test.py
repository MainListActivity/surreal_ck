#!/usr/bin/env python3
"""sck-host-health 单元测试：伪造采集输入覆盖每条告警/恢复/去重路径。"""

import importlib.machinery
import importlib.util
import json
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace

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

    def test_release_starts_are_not_restarts_without_exit_evidence(self):
        unit = "surreal-ck-hono.service"
        def run(cmd, **kwargs):
            if cmd[0] == "systemctl":
                return SimpleNamespace(returncode=0, stdout="active\n", stderr="")
            return SimpleNamespace(returncode=0, stdout="", stderr="")
        with patch.object(hh, "run_readonly", return_value="Started release 1\nStarted release 2\nStarted release 3"):
            report = hh.collect_units([unit], run=run)[unit]
        self.assertEqual(report["restarts"], 0)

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



class DbRestartTest(unittest.TestCase):
    blue = "surrealdb-bg@blue.service"
    green = "surrealdb-bg@green.service"
    boot = "a" * 32
    at = "2026-12-21T07:31:15Z"
    report_at = "2026-12-21T07:35:00Z"

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "state.json"
        self.sent, self.attempted, self.journal_requests = [], [], []
        self.fail_send = False

    def sample(self, start=100, count=0, unit=None, boot=None):
        return {"unit": unit or self.blue, "boot": boot or self.boot, "start": start,
                "restarts": count, "started_at": "2026-12-21T07:31:21Z"}

    def exit_row(self, *, unit=None, boot=None, at=200, code="exited", status=133, pid="1", main=True):
        unit = unit or self.blue
        return {
            "UNIT": unit, "_BOOT_ID": boot or self.boot, "_PID": pid, "_UID": "0",
            "MESSAGE_ID": hh.DB_EXIT_MESSAGE_ID,
            "MESSAGE": f"{unit}: {'Main' if main else 'Control'} process exited, code={code}, status={status}",
            "EXIT_CODE": code, "EXIT_STATUS": str(status), "__MONOTONIC_TIMESTAMP": str(at),
            "__REALTIME_TIMESTAMP": str(int(datetime.fromisoformat(self.at.replace("Z", "+00:00")).timestamp() * 1_000_000)),
        }

    def lifecycle_row(self, mid, mono, **fields):
        return {"UNIT": self.blue, "_BOOT_ID": self.boot, "_UID": "0", "_PID": "1",
                "MESSAGE_ID": mid, "__MONOTONIC_TIMESTAMP": str(mono), **fields}

    def plan_row(self, phase, start, count, at):
        return {
            "UNIT": self.blue, "_BOOT_ID": self.boot, "_UID": "0",
            "MESSAGE_ID": hh.DB_PLAN_MESSAGE_ID, "__MONOTONIC_TIMESTAMP": str(at),
            "SCK_DB_PLAN_ID": "92b79930-77d9-4dfe-827b-236e236998c3", "SCK_DB_PLAN_PHASE": phase,
            "SCK_DB_PLAN_START": str(start), "SCK_DB_PLAN_RESTARTS": str(count),
        }

    def poll(self, sample, rows=(), *, unit=None, mono=500, handoff=None, covered_events=()):
        def journal(queried_unit, boot):
            self.journal_requests.append((queried_unit, boot))
            return "\n".join(json.dumps(x) for x in rows)

        def send(key, severity, title, detail, at):
            self.attempted.append(key)
            if self.fail_send:
                return False
            self.sent.append((key, severity, title, detail, at))
            return True

        hh.check_db_restart(hh.State(self.path), unit or self.blue, sample, journal,
                            send, self.report_at, mono, handoff, covered_events)

    def test_old_check_misses_one_fast_recovery_new_check_alerts_once_with_exit(self):
        self.assertEqual(Harness(units={self.blue: {"active": "active", "restarts": 1}}).run(), [])
        self.poll(self.sample())
        self.assertEqual(self.sent, [])
        self.poll(self.sample(300, 1), [self.exit_row(), self.exit_row(status=99, at=220, main=False)])
        self.poll(self.sample(300, 1), [self.exit_row()], mono=3_700_000_000)
        self.assertEqual(len(self.sent), 1)
        _, severity, title, detail, occurrence = self.sent[0]
        self.assertEqual(severity, "warning")
        self.assertEqual(detail["exitCode"], 133)
        self.assertEqual(occurrence, self.at)
        self.assertIn("服务主进程退出码 133", title)
        self.assertNotIn("@", title)

    def test_counter_only_and_unplanned_start_only_each_trigger(self):
        self.poll(self.sample())
        self.poll(self.sample(100, 1))
        self.assertEqual(len(self.sent), 1)
        self.poll(self.sample(400, 1), [self.exit_row(status=9, code="killed", at=350)])
        self.assertEqual(len(self.sent), 2)
        self.assertEqual(self.sent[1][3]["ExecMainStatus"], "9")
        self.assertNotIn("exitCode", self.sent[1][3])
        self.assertNotEqual(self.sent[0][0], self.sent[1][0])

    def test_no_data_counter_reset_and_host_reboot_not_fabricated_exit(self):
        self.poll(self.sample(300, 6))
        self.poll(self.sample(300, 0))
        self.poll(None)
        self.assertEqual(self.sent, [])
        self.poll(self.sample(100, 0, boot="b" * 32))
        self.assertEqual(len(self.sent), 1)
        self.assertIn("主机重启后", self.sent[0][2])
        self.assertNotIn("exitCode", self.sent[0][3])
        self.assertEqual(self.journal_requests, [(self.blue, self.boot)])

    def test_without_valid_pid1_main_exit_no_invented_code(self):
        self.poll(self.sample())
        self.poll(self.sample(300, 1), [
            self.exit_row(unit=self.green), self.exit_row(boot="b" * 32), self.exit_row(pid="149"),
            self.exit_row(main=False), self.exit_row(at=90), self.exit_row(at=400),
        ])
        self.assertEqual(len(self.sent), 1)
        self.assertNotIn("exitCode", self.sent[0][3])
        self.assertIn("退出码未取得", self.sent[0][2])
        self.assertEqual(self.sent[0][4], self.sample()["started_at"])

    def test_manual_clean_restart_without_plan_does_not_alert(self):
        self.poll(self.sample())
        self.poll(self.sample(300, 0), [
            self.lifecycle_row(hh.UNIT_STOPPING_ID, 150),
            self.exit_row(at=180, code="killed", status=15),
            self.lifecycle_row(hh.UNIT_SUCCESS_ID, 200),
            self.lifecycle_row(hh.UNIT_STOPPED_ID, 220, JOB_RESULT="done"),
        ])
        self.assertEqual(self.sent, [])

    def test_generic_exit_receipt_deduplicates_database_warning(self):
        self.poll(self.sample())
        exit = self.exit_row(at=200)
        self.poll(self.sample(300, 1), [exit], covered_events={(self.boot, 200)})
        self.assertEqual(self.sent, [])

    def test_oom_takes_precedence_over_plan(self):
        self.poll(self.sample())
        self.poll(self.sample(300, 0), [
            self.plan_row("before", 100, 0, 150),
            self.lifecycle_row(hh.UNIT_FAILURE_ID, 210, UNIT_RESULT="oom-kill"),
            self.plan_row("after", 300, 0, 320),
        ])
        self.assertEqual(len(self.sent), 1)
        self.assertIn("内存不足被杀", self.sent[0][2])

    def test_plan_only_is_unknown_not_normal(self):
        self.poll(self.sample())
        self.poll(self.sample(300, 0), [
            self.plan_row("before", 100, 0, 150),
            self.plan_row("after", 300, 0, 320),
        ])
        self.assertEqual(len(self.sent), 1)
        self.assertIn("重启原因未知", self.sent[0][2])

    def test_manifest_selects_unique_db_and_color_switch_or_return_does_not_alert(self):
        self.assertEqual(hh.db_unit_from_manifest(["caddy.service", self.green]), self.green)
        self.assertEqual(hh.db_unit_from_manifest(["surrealdb.service"]), "surrealdb.service")
        self.assertIsNone(hh.db_unit_from_manifest([self.blue, self.green]))
        self.poll(self.sample())
        self.poll(self.sample(550, 3, unit=self.green), unit=self.green)
        self.poll(self.sample(650, 8), unit=self.blue)
        self.assertEqual(self.sent, [])
        self.assertEqual(self.journal_requests, [])

    def test_first_poll_after_handoff_alerts_on_real_restart_after_route_confirmation(self):
        self.poll(self.sample(), mono=250)
        handoff = hh.db_handoff_from_manifest(f"{self.green}|{self.boot}|350|0|400", self.green)
        sample = self.sample(470, 1, unit=self.green)
        self.poll(sample, [self.exit_row(unit=self.green, at=420)], unit=self.green, handoff=handoff)
        self.poll(sample, unit=self.green, handoff=handoff, mono=600)
        self.assertEqual(len(self.sent), 1)
        self.assertEqual(self.sent[0][3]["exitCode"], 133)

    def test_handoff_ignores_pre_cutover_start_and_bad_or_old_metadata(self):
        self.poll(self.sample(), mono=250)
        self.assertIsNone(hh.db_handoff_from_manifest(f"{self.green}|{self.boot}|450|0|400", self.green))
        h = hh.db_handoff_from_manifest(f"{self.green}|{self.boot}|350|0|400", self.green)
        self.poll(self.sample(395, 1, unit=self.green), unit=self.green, handoff=h)
        self.assertEqual(self.sent, [])
        self.poll(self.sample(600, 2, unit=self.green), unit=self.green, mono=700, handoff=h)
        self.assertEqual(len(self.sent), 1)

    def test_precise_same_color_plan_and_pending_during_restart_do_not_alert(self):
        before = self.plan_row("before", 100, 3, 150)
        after = self.plan_row("after", 200, 0, 220)
        self.poll(self.sample(100, 3))
        post = self.sample(200, 0)
        self.poll(post, [before], mono=210)
        self.assertEqual(self.sent, [])
        self.assertEqual(hh.State(self.path).entry(hh.DB_RESTART_STATE)["baseline"]["start"], 100)
        self.poll(post, [before, after,
                         self.lifecycle_row(hh.UNIT_SUCCESS_ID, 180),
                         self.lifecycle_row(hh.UNIT_STOPPED_ID, 190, JOB_RESULT="done")], mono=250)
        self.assertEqual(self.sent, [])
        self.assertEqual(hh.State(self.path).entry(hh.DB_RESTART_STATE)["baseline"]["start"], 200)
        self.poll(self.sample(300, 1), [before, after, self.exit_row(at=260)], mono=350)
        self.assertEqual(len(self.sent), 1)
        self.assertEqual(self.sent[0][3]["exitCode"], 133)

    def test_crash_during_plan_is_not_hidden(self):
        self.poll(self.sample())
        self.poll(self.sample(300, 0), [
            self.plan_row("before", 100, 0, 150),
            self.exit_row(at=200),
            self.plan_row("after", 300, 0, 320),
        ])
        self.assertEqual(len(self.sent), 1)
        self.assertEqual(self.sent[0][3]["exitCode"], 133)

    def test_genuine_restart_before_plan_not_hidden_and_untrusted_plan_expires(self):
        before = self.plan_row("before", 160, 1, 182)
        after = self.plan_row("after", 250, 0, 270)
        self.poll(self.sample())
        self.poll(self.sample(250, 0), [before, after, self.exit_row(at=140)])
        self.assertEqual(len(self.sent), 1)
        self.assertEqual(self.sent[0][3]["exitCode"], 133)
        intent = self.plan_row("before", 250, 0, 320)
        fake = {**self.plan_row("after", 400, 0, 430), "_UID": "1234"}
        self.poll(self.sample(400, 0), [intent, fake], mono=hh.DB_PLAN_PENDING_US + 321)
        self.assertEqual(len(self.sent), 2)

    def test_delivery_failure_keeps_event_across_switch_and_retries_same_key(self):
        self.poll(self.sample())
        self.fail_send = True
        self.poll(self.sample(300, 1), [self.exit_row()])
        self.assertEqual(self.sent, [])
        self.fail_send = False
        self.poll(self.sample(400, 0, unit=self.green), unit=self.green)
        self.poll(self.sample(400, 0, unit=self.green), unit=self.green)
        self.assertEqual(len(self.sent), 1)
        self.assertEqual(self.attempted, [self.sent[0][0], self.sent[0][0]])

    def test_systemctl_snapshot_uses_read_only_fields_and_missing_data_is_not_a_restart(self):
        with tempfile.TemporaryDirectory() as tmp:
            boot_id = Path(tmp) / "boot"
            boot_id.write_text(self.boot, encoding="ascii")
            output = ("LoadState=loaded\nActiveState=active\nNRestarts=6\n"
                      "ExecMainStartTimestampMonotonic=1234\nExecMainStartTimestamp=Mon 2026-12-21 07:31:21 UTC\n")
            def run(cmd, **kwargs):
                self.assertEqual(cmd[:2], ["systemctl", "show"])
                self.assertIn("--property=NRestarts", cmd)
                self.assertEqual(cmd[-1], self.blue)
                self.assertEqual(kwargs["env"]["TZ"], "UTC")
                return SimpleNamespace(returncode=0, stdout=output)
            self.assertEqual(hh.collect_db_restart_snapshot(self.blue, run, boot_id), self.sample(1234, 6))
            for rc, body in ((1, output), (0, ""), (0, output.replace("active\n", "activating\n")),
                             (0, output.replace("NRestarts=6", "NRestarts=x"))):
                self.assertIsNone(hh.collect_db_restart_snapshot(
                    self.blue, lambda *a, **kw: SimpleNamespace(returncode=rc, stdout=body), boot_id))


class UnitExitEvidenceTest(unittest.TestCase):
    unit = "surreal-ck-hono.service"
    boot = "a" * 32

    def row(self, mid, mono, **fields):
        return {
            "UNIT": self.unit, "_BOOT_ID": self.boot, "_UID": "0", "_PID": "1",
            "MESSAGE_ID": mid, "__MONOTONIC_TIMESTAMP": str(mono),
            "__REALTIME_TIMESTAMP": str(int(NOW_TS * 1_000_000) + mono), **fields,
        }

    def exit(self, mono, code, status):
        return self.row(hh.DB_EXIT_MESSAGE_ID, mono, EXIT_CODE=code,
                        EXIT_STATUS=str(status),
                        MESSAGE=f"{self.unit}: Main process exited, code={code}, status={status}")

    def clean(self, start):
        return [self.row(hh.UNIT_STOPPING_ID, start),
                self.exit(start + 1, "killed", 15),
                self.row(hh.UNIT_SUCCESS_ID, start + 2),
                self.row(hh.UNIT_STOPPED_ID, start + 3, JOB_RESULT="done"),
                self.row(hh.UNIT_STARTED_ID, start + 4)]

    def observe(self, rows):
        return hh.restart_observations("\n".join(json.dumps(row) for row in rows), self.unit)

    def test_clean_release_and_consecutive_release(self):
        for rows in (self.clean(10), self.clean(10) + self.clean(20)):
            with self.subTest(rows=len(rows)):
                report = self.observe(rows)
                self.assertEqual(report["restarts"], 0)
                self.assertFalse(report["restart_unknown"])
                self.assertEqual(report["events"], [])

    def test_crash_auto_restarts_and_reports_exact_reason(self):
        report = self.observe([self.exit(10, "exited", 42),
                               self.row(hh.UNIT_FAILURE_ID, 11, UNIT_RESULT="exit-code"),
                               self.row(hh.UNIT_RESTART_ID, 12),
                               self.row(hh.UNIT_STARTED_ID, 20)])
        self.assertEqual(report["restarts"], 1)
        self.assertFalse(report["restart_unknown"])
        self.assertEqual(report["events"][0]["detail"]["exitCode"], 42)
        self.assertIsNotNone(report["events"][0]["at"])

    def test_crash_during_release_and_signal_outside_stop(self):
        for exit in (self.exit(11, "exited", 7), self.exit(11, "killed", 9),
                     self.exit(9, "killed", 15)):
            rows = [self.row(hh.UNIT_STOPPING_ID, 10), exit,
                    self.row(hh.UNIT_SUCCESS_ID, 12),
                    self.row(hh.UNIT_STOPPED_ID, 13, JOB_RESULT="done"),
                    self.row(hh.UNIT_STARTED_ID, 14)]
            report = self.observe(rows)
            self.assertEqual(report["restarts"], 1)
            self.assertFalse(report["restart_unknown"])

    def test_oom_is_classified_and_combined_with_signal(self):
        report = self.observe([self.exit(10, "killed", 9),
                               self.row(hh.UNIT_FAILURE_ID, 11, UNIT_RESULT="oom-kill"),
                               self.row(hh.UNIT_RESTART_ID, 12),
                               self.row(hh.UNIT_STARTED_ID, 20)])
        self.assertEqual(report["restarts"], 1)
        event = report["events"][0]
        self.assertIn("内存不足被杀", event["reason"])
        self.assertEqual(event["detail"]["ExecMainStatus"], "9")

    def test_missing_evidence_is_unknown_and_false_proofs_fail(self):
        rows = [self.row(hh.UNIT_SUCCESS_ID, 10, _PID="99"),
                self.row(hh.UNIT_STOPPED_ID, 11, JOB_RESULT="done", _UID="1000"),
                self.row(hh.UNIT_STARTED_ID, 12)]
        self.assertTrue(self.observe(rows)["restart_unknown"])
        self.assertTrue(hh.restart_observations(None, self.unit)["restart_unknown"])
        self.assertTrue(hh.restart_observations("not JSON", self.unit)["restart_unknown"])
        self.assertTrue(self.observe([self.row(hh.UNIT_STARTED_ID, 10)])["restart_unknown"])

    def test_unit_exit_once_per_event_and_failed_delivery_retried(self):
        report = self.observe([self.exit(10, "exited", 5), self.row(hh.UNIT_STARTED_ID, 20)])
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "state.json"
            attempts = []
            def send(key, severity, title, detail, at):
                attempts.append((key, severity, title, detail, at))
                return len(attempts) > 1
            for now in (NOW_TS, NOW_TS + 300, NOW_TS + 600):
                hh.check_unit_exit_events(hh.State(path), {self.unit: report}, None, send, NOW.isoformat(), now)
            self.assertEqual(len(attempts), 2)
            self.assertEqual(attempts[0], attempts[1])
            self.assertIn("退出码 5", attempts[1][2])

    def test_database_event_is_staged_even_without_snapshot(self):
        report = self.observe([self.exit(10, "exited", 42)])
        with tempfile.TemporaryDirectory() as tmp:
            attempts = []
            def send(*args):
                attempts.append(args)
                return True
            staged = hh.check_unit_exit_events(hh.State(Path(tmp) / "state.json"),
                                              {self.unit: report}, self.unit, send,
                                              NOW.isoformat(), NOW_TS)
            self.assertEqual(staged, {(self.boot, 10)})
            self.assertEqual(len(attempts), 1)

    def test_collect_units_reads_trusted_records_and_missing_data(self):
        rows = self.clean(10)
        calls = []
        def run(cmd, **kwargs):
            calls.append(cmd)
            if cmd[0] == "systemctl":
                return SimpleNamespace(returncode=0, stdout="LoadState=loaded\nActiveState=active\n"
                                       "NRestarts=0\nExecMainStartTimestampMonotonic=13\n", stderr="")
            return SimpleNamespace(returncode=0, stdout="\n".join(json.dumps(r) for r in rows), stderr="")
        report = hh.collect_units([self.unit], run=run)[self.unit]
        self.assertEqual(report["active"], "active")
        self.assertEqual(report["restarts"], 0)
        self.assertFalse(report["restart_unknown"])
        self.assertEqual([cmd[0] for cmd in calls], ["systemctl", "journalctl"])
        def failed(cmd, **kwargs):
            if cmd[0] == "systemctl":
                return run(cmd, **kwargs)
            return SimpleNamespace(returncode=1, stdout="", stderr="journal unavailable")
        self.assertTrue(hh.collect_units([self.unit], run=failed)[self.unit]["restart_unknown"])

    def test_changed_snapshot_without_journal_is_unknown(self):
        with tempfile.TemporaryDirectory() as tmp:
            state = hh.State(Path(tmp) / "state.json")
            for start in (10, 20):
                report = {"snapshot": {"boot": self.boot, "start": start, "restarts": 0},
                          **self.observe([])}
                hh.check_unit_exit_events(state, {self.unit: report}, None,
                                          lambda *_: self.fail("no known exit"), NOW.isoformat(), NOW_TS)
            self.assertTrue(report["restart_unknown"])


class BgRestartMarkerTest(unittest.TestCase):
    @staticmethod
    def library():
        path = MODULE_PATH.parent.parent / "surrealdb-bg-update.sh"
        return path.read_text(encoding="utf-8").split('case "$' + '{1:-}" in', 1)[0]

    def test_script_writes_before_and_after_only_manual_restart(self):
        shell = r'''
marker_dir=$1
mode=$2
timeout() {
  shift
  case $1 in
    systemctl)
      shift
      if [[ $1 != show ]]; then return 31; fi
      if [[ -e $marker_dir/restarted ]]; then
        printf 'ExecMainStartTimestampMonotonic=200\nNRestarts=%s\n' "$mode"
      else
        printf 'ExecMainStartTimestampMonotonic=100\nNRestarts=2\n'
      fi
      ;;
    logger) cat >> "$marker_dir/journal" ;;
    *) return 32 ;;
  esac
}
systemctl() {
  if [[ $1 != restart || $2 != surrealdb-bg@blue.service ]]; then return 33; fi
  grep -q '^SCK_DB_PLAN_PHASE=before$' "$marker_dir/journal" || return 34
  touch "$marker_dir/restarted"
}
host_health_restart_db_unit surrealdb-bg@blue.service
'''
        for counter, phase in (("0", "after"), ("1", "aborted")):
            with self.subTest(counter=counter), tempfile.TemporaryDirectory() as tmp:
                p = subprocess.run(["bash", "-s", "--", tmp, counter], input=self.library() + shell,
                                   cwd=tmp, text=True, capture_output=True, timeout=5)
                self.assertEqual(p.returncode, 0, p.stderr)
                contents = (Path(tmp) / "journal").read_text(encoding="utf-8")
                self.assertIn(f"MESSAGE_ID={hh.DB_PLAN_MESSAGE_ID}", contents)
                self.assertIn(f"SCK_DB_PLAN_PHASE={phase}", contents)
                self.assertEqual(contents.count("UNIT=surrealdb-bg@blue.service"), 2)
                if phase == "after":
                    self.assertIn("SCK_DB_PLAN_START=200\nSCK_DB_PLAN_RESTARTS=0", contents)
                else:
                    self.assertNotIn("SCK_DB_PLAN_PHASE=after", contents)

    def test_script_replaces_manifest_and_handoff_in_one_write(self):
        shell = r'''
STATE=$1
HOST_HEALTH_ENV_FILE="$1/manifest"
host_health_write_env() {
  printf 'write\n' >> "$STATE/writes"
  cp "$1" "$HOST_HEALTH_ENV_FILE"
}
host_health_track green '100 2' 500
'''
        with tempfile.TemporaryDirectory() as tmp:
            manifest = Path(tmp) / "manifest"
            manifest.write_text("SAMPLE=keep\nHOST_HEALTH_UNITS=surrealdb-bg@blue.service\n"
                                "HOST_HEALTH_DB_HANDOFF=stale\n", encoding="utf-8")
            p = subprocess.run(["bash", "-s", "--", tmp], input=self.library() + shell,
                               cwd=tmp, text=True, capture_output=True, timeout=5)
            self.assertEqual(p.returncode, 0, p.stderr)
            data = hh.read_env(manifest)
            self.assertEqual(data["SAMPLE"], "keep")
            self.assertIn("surrealdb-bg@green.service", data["HOST_HEALTH_UNITS"])
            self.assertNotIn("surrealdb-bg@blue.service", data["HOST_HEALTH_UNITS"])
            handoff = hh.db_handoff_from_manifest(data["HOST_HEALTH_DB_HANDOFF"], "surrealdb-bg@green.service")
            self.assertIsNotNone(handoff)
            self.assertEqual((handoff["start"], handoff["restarts"], handoff["cutover"]), (100, 2, 500))
            self.assertEqual((Path(tmp) / "writes").read_text(encoding="utf-8"), "write\n")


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
                "db_restart": lambda _unit: None,
            }
            rc = hh.main(["--state-dir", tmp, "--ops-env-file", "/nonexistent",
                          "--ops-alert-bin", str(Path(__file__).parent.parent / "ops-alert" / "sck-ops-alert.py")],
                         collectors=collectors, now=NOW)
            self.assertEqual(rc, 0)


if __name__ == "__main__":
    unittest.main()
