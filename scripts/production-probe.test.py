#!/usr/bin/env python3
"""scripts/production-probe.py 的离线单元测试。"""

import base64
import datetime as dt
import importlib.util
import importlib.machinery
import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

HERE = Path(__file__).resolve().parent
SPEC = importlib.util.spec_from_file_location("production_probe", HERE / "production-probe.py")
probe = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = probe
assert SPEC.loader is not None
SPEC.loader.exec_module(probe)

NOW = dt.datetime(2026, 12, 7, 12, 0, tzinfo=dt.timezone.utc)
def result(name, ok=True, error=None):
    return probe.CheckResult(name, ok, 12, error)


class ValidationTests(unittest.TestCase):
    def test_health_payload_contract(self):
        probe.validate_health_payload({"status": "ok", "surrealdb": "up", "quotaWorker": {"ok": True}})
        probe.validate_health_payload({
            "status": "ok",
            "surrealdb": "up",
            "quotaWorker": {"ok": True},
            "config": {"ok": True, "featuresMisconfigured": [], "featuresOff": ["ai-decision-model"]},
        })
        # 过渡例外：D42 前版本无法区分 typesafe 主动关闭；只允许精确这一项。
        probe.validate_health_payload({
            "status": "degraded",
            "surrealdb": "up",
            "quotaWorker": {"ok": True},
            "config": {"ok": False, "featuresMisconfigured": ["ai-decision-model"]},
        })
        for payload in (
            {"status": "down", "surrealdb": "up", "quotaWorker": {"ok": True}},
            {"status": "ok", "surrealdb": "down", "quotaWorker": {"ok": True}},
            {"status": "degraded", "surrealdb": "down", "quotaWorker": {"ok": True}},
            {"status": "degraded", "surrealdb": "up", "quotaWorker": {"ok": True}},
            {"status": "ok", "surrealdb": "up", "quotaWorker": {"ok": False}},
            {"status": "ok", "surrealdb": "up"},
            {"status": "ok", "surrealdb": "up", "quotaWorker": {"ok": True}, "config": {"ok": "false"}},
            {"status": "degraded", "surrealdb": "up", "quotaWorker": {"ok": True}, "config": {"ok": False, "featuresMisconfigured": ["ai-decision-model", "meeting-turn"]}},
            {"status": "degraded", "surrealdb": "up", "quotaWorker": {"ok": True}, "config": {"ok": False, "featuresMisconfigured": ["ai-decision-model"], "featuresOff": []}},
        ):
            with self.assertRaises(probe.ProbeError, msg=json.dumps(payload)):
                probe.validate_health_payload(payload)

    def test_runtime_payload_contract(self):
        probe.validate_runtime_payload({"sha": "a" * 40, "deploymentId": "123-1"})
        for payload in (
            {"sha": "A" * 40, "deploymentId": "123-1"},
            {"sha": "a" * 40, "deploymentId": "deploy"},
            {"sha": "a" * 39, "deploymentId": "123-1"},
        ):
            with self.assertRaises(probe.ProbeError, msg=json.dumps(payload)):
                probe.validate_runtime_payload(payload)

    def test_marketing_html_requires_exact_canonical(self):
        body = '<html><head><link rel="canonical" href="https://www.maplayer.top/zh/"><title>吉吉</title></head>'
        probe.validate_marketing_html(body, "https://www.maplayer.top/zh/")
        with self.assertRaises(probe.ProbeError):
            probe.validate_marketing_html(body.replace("/zh/", "/"), "https://www.maplayer.top/zh/")

    def test_extract_asset_path_prefers_js(self):
        html = '<link href="/assets/main-a.css"><script src="/assets/main-b.js"></script>'
        self.assertEqual(probe.extract_asset_path(html), "/assets/main-b.js")
        with self.assertRaises(probe.ProbeError):
            probe.extract_asset_path("<html>no asset</html>")

    def test_websocket_accept_rfc_vector(self):
        self.assertEqual(
            probe.websocket_accept("dGhlIHNhbXBsZSBub25jZQ=="),
            "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=",
        )


class StateTests(unittest.TestCase):
    def test_state_roundtrip_and_invalid_fallback(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "state.json"
            state = probe.initial_state()
            state.update({"consecutiveFailures": 2, "incidentOpen": True, "incidentStartedAt": "2026-12-07T00:00:00Z"})
            probe.write_state(path, state)
            loaded = probe.read_state(path)
            self.assertEqual(loaded["consecutiveFailures"], 2)
            self.assertTrue(loaded["incidentOpen"])
            path.write_text("not json", encoding="utf-8")
            self.assertEqual(probe.read_state(path)["consecutiveFailures"], 0)


class MainTransitionTests(unittest.TestCase):
    def run_probe(self, tmp, check_results, env=None):
        with mock.patch.object(probe, "deploy_production_active", return_value=False), \
             mock.patch.object(probe, "run_checks", return_value=check_results), \
             mock.patch.object(probe, "send_company_ops_alert") as send:
            code = probe.main(["--state-file", str(Path(tmp) / "state.json")], env=env or {}, now=NOW)
        return code, send, probe.read_state(Path(tmp) / "state.json")

    def test_two_consecutive_failures_open_one_incident_and_recovery_closes_it(self):
        with tempfile.TemporaryDirectory() as tmp:
            failing = [result("app-health", False, "HTTP 500")]
            code, send, state = self.run_probe(tmp, failing)
            self.assertEqual(code, 0)
            send.assert_not_called()
            self.assertEqual(state["consecutiveFailures"], 1)
            self.assertFalse(state["incidentOpen"])

            code, send, state = self.run_probe(tmp, failing)
            self.assertEqual(code, 0)
            send.assert_called_once()
            alert = send.call_args.args[0]
            self.assertEqual(alert["key"], probe.INCIDENT_KEY)
            self.assertEqual(alert["severity"], "critical")
            self.assertEqual(alert["source"], "surreal-ck-host")
            self.assertEqual(alert["detail"], {"environment": "production", "consecutiveFailures": 2, "failures": 1, "threshold": 2})
            self.assertTrue(state["incidentOpen"])
            self.assertEqual(state["consecutiveFailures"], 2)

            code, send, state = self.run_probe(tmp, failing)
            self.assertEqual(code, 0)
            send.assert_not_called()
            self.assertEqual(state["consecutiveFailures"], 3)

            code, send, state = self.run_probe(tmp, [result("app-health")])
            self.assertEqual(code, 0)
            send.assert_called_once()
            recovery = send.call_args.args[0]
            self.assertEqual(recovery["severity"], "info")
            self.assertIn(":recovery:", recovery["key"])
            self.assertFalse(state["incidentOpen"])
            self.assertEqual(state["consecutiveFailures"], 0)

    def test_single_failure_recovery_does_not_send_recovery_noise(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.run_probe(tmp, [result("app-health", False, "timeout")])
            code, send, state = self.run_probe(tmp, [result("app-health")])
            self.assertEqual(code, 0)
            send.assert_not_called()
            self.assertEqual(state["consecutiveFailures"], 0)

    def test_failed_incident_delivery_is_retried_on_next_failure(self):
        with tempfile.TemporaryDirectory() as tmp:
            failing = [result("app-health", False, "HTTP 500")]
            with mock.patch.object(probe, "deploy_production_active", return_value=False), \
                 mock.patch.object(probe, "run_checks", return_value=failing), \
                 mock.patch.object(probe, "send_company_ops_alert", side_effect=probe.ProbeError("公司 ops_alert 发送失败：RuntimeError")) as send:
                self.run_probe(tmp, failing)
                code = probe.main(["--state-file", str(Path(tmp) / "state.json")], env={}, now=NOW)
            self.assertEqual(code, 2)
            self.assertEqual(send.call_count, 1)
            state = probe.read_state(Path(tmp) / "state.json")
            self.assertFalse(state["incidentOpen"])
            self.assertEqual(state["consecutiveFailures"], 2)

    def test_deploy_production_suppression_preserves_state_and_skips_checks(self):
        with tempfile.TemporaryDirectory() as tmp:
            state_path = Path(tmp) / "state.json"
            state = probe.initial_state()
            state["consecutiveFailures"] = 1
            probe.write_state(state_path, state)
            with mock.patch.object(probe, "deploy_production_active", return_value=True), \
                 mock.patch.object(probe, "run_checks") as checks:
                code = probe.main(["--state-file", str(state_path)], env={}, now=NOW)
            self.assertEqual(code, 0)
            checks.assert_not_called()
            self.assertEqual(probe.read_state(state_path)["consecutiveFailures"], 1)

    def test_origin_deploy_lock_suppresses_without_github_api(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            lock = root / "deploy-state" / "lock"
            lock.mkdir(parents=True)
            state_path = root / "state.json"
            state = probe.initial_state()
            state["consecutiveFailures"] = 1
            probe.write_state(state_path, state)
            with mock.patch.object(probe, "deploy_production_active") as github_status, \
                 mock.patch.object(probe, "run_checks") as checks:
                code = probe.main([
                    "--state-file", str(state_path),
                    "--deploy-lock-path", str(lock),
                ], env={}, now=NOW)
            self.assertEqual(code, 0)
            github_status.assert_not_called()
            checks.assert_not_called()
            self.assertEqual(probe.read_state(state_path)["consecutiveFailures"], 1)

    def test_alert_detail_does_not_include_secret_environment(self):
        alert = probe.build_incident_alert(
            [result("app-health", False, "HTTP 500")],
            {"consecutiveFailures": 2, "firstFailureAt": "2026-12-07T00:00:00Z"},
            NOW,
        )
        encoded = json.dumps(alert, ensure_ascii=False)
        self.assertNotIn("OPS_ALERT_COMPANY_KEY", encoded)
        self.assertNotIn("secret", encoded.lower())


    def test_alert_source_and_detail_match_company_ops_alert_whitelist(self):
        incident = probe.build_incident_alert(
            [result("app-health", False, "HTTP 500")],
            {"consecutiveFailures": 2},
            NOW,
        )
        drill = probe.build_test_alert(
            [result("app-health", False, "DNS"), result("runtime-version")],
            "123",
            NOW,
        )
        self.assertEqual(incident["source"], "surreal-ck-host")
        self.assertEqual(drill["source"], "surreal-ck-host")
        for alert in (incident, drill):
            self.assertIn(alert["severity"], {"critical", "warning", "info"})
            self.assertLessEqual(len(alert["title"]), 200)
            self.assertLessEqual(len(alert["key"]), 200)
            self.assertTrue(set(alert["detail"]).issubset({"environment", "consecutiveFailures", "failures", "threshold"}))
        self.assertEqual(drill["detail"]["failures"], 1)


class DeploymentStatusTests(unittest.TestCase):
    def test_deploy_production_active_reads_in_progress_and_queued(self):
        calls = []

        def fake_api(url, token):
            calls.append(url)
            if "status=in_progress" in url:
                return {"workflow_runs": []}
            return {"workflow_runs": [{"id": 1}]}

        with mock.patch.object(probe, "github_api_json", side_effect=fake_api):
            self.assertTrue(probe.deploy_production_active("owner/repo", "token"))
        self.assertEqual(len(calls), 2)

    def test_deploy_production_api_error_is_unknown_not_failure(self):
        with mock.patch.object(probe, "github_api_json", side_effect=TimeoutError):
            self.assertIsNone(probe.deploy_production_active("owner/repo", "token"))


class LocalAlertTransportTests(unittest.TestCase):
    def test_local_sender_uses_installed_host_module_without_logging_configuration(self):
        alert = {"key": "fixture:key", "severity": "critical"}
        module = mock.Mock()
        module.DEFAULT_ENV_FILE = "/etc/surreal-ck/server.env"
        module.read_env.return_value = {"OPS_ALERT_COMPANY_URL": "configured", "OPS_ALERT_COMPANY_KEY": "configured"}
        module.company_config.return_value = {"url": "configured"}
        with mock.patch.object(probe, "load_host_ops_alert_sender", return_value=module):
            probe.send_local_company_ops_alert(alert)
        module.read_env.assert_called_once_with("/etc/surreal-ck/server.env")
        module.send_company.assert_called_once_with({"url": "configured"}, alert)

    def test_local_sender_missing_company_config_is_controlled_error(self):
        module = mock.Mock()
        module.DEFAULT_ENV_FILE = "/etc/surreal-ck/server.env"
        module.read_env.return_value = {}
        module.company_config.return_value = None
        with mock.patch.object(probe, "load_host_ops_alert_sender", return_value=module):
            with self.assertRaisesRegex(probe.ProbeError, "missing-company-config"):
                probe.send_local_company_ops_alert({"key": "fixture:key"})

    def test_local_alert_flag_reaches_transport(self):
        with tempfile.TemporaryDirectory() as tmp:
            failing = [result("app-health", False, "HTTP 500")]
            with mock.patch.object(probe, "deploy_production_active", return_value=False), \
                 mock.patch.object(probe, "run_checks", return_value=failing), \
                 mock.patch.object(probe, "send_company_ops_alert") as send:
                probe.main(["--state-file", str(Path(tmp) / "state.json")], env={}, now=NOW)
                probe.main([
                    "--state-file", str(Path(tmp) / "state.json"),
                    "--local-alert",
                ], env={}, now=NOW)
            self.assertTrue(send.call_args.kwargs["local"])


class SshAlertTransportTests(unittest.TestCase):
    def test_remote_script_embeds_alert_as_base64_and_uses_installed_host_sender(self):
        alert = {"key": "fixture:key", "severity": "critical", "title": "演练", "detail": {"x": 1}, "source": "fixture", "occurred_at": "2026-12-07T00:00:00Z"}
        script = probe.remote_alert_script(alert)
        self.assertIn("/usr/local/sbin/sck-ops-alert", script)
        self.assertIn("SourceFileLoader", script)
        self.assertIn("module.send_company(company, alert)", script)
        self.assertNotIn("fixture:key", script)
        self.assertNotIn("OPS_ALERT_COMPANY_KEY", script)

    def test_source_file_loader_loads_extensionless_host_sender(self):
        source = HERE / "deploy" / "ops-alert" / "sck-ops-alert.py"
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "sck-ops-alert"
            target.write_text(source.read_text(encoding="utf-8"), encoding="utf-8")
            loader = importlib.machinery.SourceFileLoader("sck_ops_alert_fixture", str(target))
            spec = importlib.util.spec_from_loader("sck_ops_alert_fixture", loader)
            module = importlib.util.module_from_spec(spec)
            sys.modules[spec.name] = module
            loader.exec_module(module)
        self.assertTrue(callable(module.send_company))

    def test_send_uses_batch_ssh_stdin_without_exposing_alert_on_command_line(self):
        alert = {"key": "fixture:key", "severity": "critical"}
        completed = subprocess.CompletedProcess(["ssh"], 0, stdout="[probe-alert-send] sent\n", stderr="")
        with mock.patch.object(probe.subprocess, "run", return_value=completed) as run:
            probe.send_company_ops_alert(alert, {})
        command = run.call_args.args[0]
        self.assertEqual(command[:2], ["ssh", "-o"])
        self.assertEqual(command[-3:], ["origin", "python3", "-"])
        self.assertNotIn("fixture:key", " ".join(command))
        self.assertIn("fixture:key", json.dumps(base64.b64decode(run.call_args.kwargs["input"].split('ALERT_B64 = "')[1].split('"')[0]).decode("utf-8")))

    def test_controlled_remote_failure_reason_is_returned_without_ssh_noise(self):
        completed = subprocess.CompletedProcess(["ssh"], 1, stdout="", stderr="ssh noise\n[probe-alert-send] failed: missing-company-config\n")
        with mock.patch.object(probe.subprocess, "run", return_value=completed):
            with self.assertRaisesRegex(probe.ProbeError, "missing-company-config"):
                probe.send_company_ops_alert({"key": "fixture:key"}, {})


class HostSystemdContractTests(unittest.TestCase):
    def test_wrapper_uses_current_release_local_alert_and_deploy_lock(self):
        wrapper = (HERE / "deploy" / "production-probe" / "sck-production-probe").read_text(encoding="utf-8")
        self.assertIn("/home/ubuntu/surreal_ck/current/scripts/production-probe.py", wrapper)
        self.assertIn("--local-alert", wrapper)
        self.assertIn("--deploy-lock-path /home/ubuntu/surreal_ck/deploy-state/lock", wrapper)
        self.assertIn("/var/lib/surreal-ck/production-probe/state.json", wrapper)
        self.assertNotIn("OPS_ALERT_COMPANY_KEY", wrapper)

    def test_systemd_unit_contract(self):
        directory = HERE / "deploy" / "production-probe"
        service = (directory / "sck-production-probe.service").read_text(encoding="utf-8")
        timer = (directory / "sck-production-probe.timer").read_text(encoding="utf-8")
        self.assertIn("Type=oneshot", service)
        self.assertIn("User=ubuntu", service)
        self.assertIn("ExecStart=/usr/local/sbin/sck-production-probe", service)
        self.assertIn("TimeoutStartSec=90s", service)
        self.assertIn("ReadWritePaths=/var/lib/surreal-ck/production-probe", service)
        self.assertIn("OnCalendar=*-*-* *:02/5:00", timer)
        self.assertIn("Persistent=true", timer)
        self.assertIn("Unit=sck-production-probe.service", timer)


if __name__ == "__main__":
    unittest.main()
