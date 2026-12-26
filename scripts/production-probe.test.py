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
    def test_health_down_and_recovery_over_http(self):
        url = "https://example.invalid/health"
        up = b'{"status":"ok","surrealdb":"up","quotaWorker":{"ok":true}}'
        down = b'{"status":"degraded","surrealdb":"down","quotaWorker":{"ok":true}}'
        for code, data, expected in [(200, up, True), (503, down, False), (200, down, False), (200, up, True)]:
            response = probe.FetchResponse(code, {}, data, url)
            with mock.patch.object(probe, "fetch", return_value=response):
                check = probe.check_json_endpoint("app-health", url, probe.validate_health_payload)
                self.assertEqual(check.ok, expected)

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

    def test_login_probe_uses_only_anonymous_html_and_fixed_failure_metadata(self):
        url = "https://app.example.invalid/auth/login"
        ray = "0123456789abcdef-SJC"
        for code, headers, body, expected in (
            (200, {"Content-Type": "text/html"}, b'<div id="app"></div><script src="/assets/a.js"></script>', None),
            (503, {"CF-Ray": ray}, b'PRIVATE_BODY', f"http_status=503 cf_ray={ray}"),
            (302, {"Location": "https://idp.invalid/authorize"}, b'PRIVATE_BODY', "http_status=302"),
            (200, {"Content-Type": "text/html"}, b'PRIVATE_BODY', "invalid_document"),
            (200, {"Content-Type": "text/html"}, b'<div id="app"></div><link href="/assets/a.css">', "invalid_document"),
            (200, {"Content-Type": "text/html"}, b'<div data-id="app"></div><script src="/assets/a.js">', "invalid_document"),
        ):
            with mock.patch.object(probe, "fetch", return_value=probe.FetchResponse(code, headers, body, url)) as request:
                actual = probe.check_login_entry("https://app.example.invalid")
                self.assertEqual(actual.ok, expected is None)
                self.assertEqual(actual.error, expected)
                request.assert_called_once_with(url, accept="text/html")
        with mock.patch.object(probe, "fetch", side_effect=probe.ProbeError("PRIVATE_BODY")):
            self.assertEqual(probe.check_login_entry("https://app.example.invalid").error, "transport")

    def test_websocket_accept_rfc_vector(self):
        self.assertEqual(
            probe.websocket_accept("dGhlIHNhbXBsZSBub25jZQ=="),
            "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=",
        )


class StateTests(unittest.TestCase):
    def test_public_projection_ignores_diagnostics_and_adjacent_files(self):
        stub = "SYNTHETIC_PRIVATE_MARKER"
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "state.json"
            (path.parent / "trace.zip").write_text(stub)
            (path.parent / "fake-credential").write_text(stub)
            base = {"consecutiveFailures": 17, "incidentOpen": True, "incidentStartedAt": "2026-12-10T07:15:12Z"}
            for kind, extra in (("probe", {"version": 1, "contract": {**base, "lastRunAt": None, "debug": stub}}),
                                ("synth", {"incidentDelivered": False, "consecutiveNotEnabled": 9, "notEnabledAlerted": False})):
                source = {**base, **extra, "diagnostic": stub}
                path.write_text(json.dumps(source))
                cmd = [sys.executable, str(HERE / "ci/public-monitor-state.py"), kind, str(path)]
                run = subprocess.run(cmd, capture_output=True, text=True)
                self.assertEqual(run.returncode, 0)
                result = json.loads(run.stdout)
                expected = dict(base | extra)
                if kind == "synth":
                    expected.update(accountExpiryAlertedFor=None, expiryProbeConsecutiveUnknown=0, expiryProbeUnknownAlerted=False,
                                    prodQaAlerted=None, prodQaUnknown=0)
                self.assertEqual(result.keys(), expected.keys())
                self.assertEqual(result["consecutiveFailures"], 2)
                self.assertNotIn(stub, run.stdout + run.stderr)
                if kind == "probe":
                    self.assertEqual(result["contract"].keys(), {*base, "lastRunAt"})
                for field, bad in (("incidentStartedAt", stub), ("incidentStartedAt", "2026-02-31T00:00:00Z"),
                                   ("consecutiveFailures", True), ("incidentOpen", stub)):
                    path.write_text(json.dumps({**source, field: bad}))
                    rejected = subprocess.run(cmd, capture_output=True, text=True)
                    self.assertNotEqual(rejected.returncode, 0)
                    self.assertEqual(rejected.stdout, "")
                    self.assertEqual(rejected.stderr.strip(), "monitor_state=invalid")
            alias = path.parent / "link.json"
            alias.symlink_to(path)
            failed = subprocess.run([*cmd[:-1], str(alias)], capture_output=True, text=True)
            self.assertNotEqual(failed.returncode, 0)
            self.assertEqual(failed.stdout, "")

    def test_public_projection_preserves_synth_expiry_scalars(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "state.json"
            source = {
                "consecutiveFailures": 0,
                "incidentOpen": False,
                "incidentDelivered": False,
                "incidentStartedAt": None,
                "consecutiveNotEnabled": 0,
                "notEnabledAlerted": False,
                "accountExpiryAlertedFor": "2027-01-10T09:26:20.397Z",
                "expiryProbeConsecutiveUnknown": 7,
                "expiryProbeUnknownAlerted": True,
                "prodQaAlerted": "stuck",
                "prodQaUnknown": 9,
            }
            path.write_text(json.dumps(source))
            run = subprocess.run(
                [sys.executable, str(HERE / "ci/public-monitor-state.py"), "synth", str(path)],
                capture_output=True,
                text=True,
            )
            self.assertEqual(run.returncode, 0, run.stderr)
            result = json.loads(run.stdout)
            self.assertEqual(result["accountExpiryAlertedFor"], "2027-01-10T09:26:20.397Z")
            self.assertEqual(result["expiryProbeConsecutiveUnknown"], 3)
            self.assertIs(result["expiryProbeUnknownAlerted"], True)
            self.assertEqual((result["prodQaAlerted"], result["prodQaUnknown"]), ("stuck", 3))
            path.write_text(json.dumps({**source, "prodQaAlerted": "run 123 failed"}))
            self.assertNotEqual(subprocess.run(
                [sys.executable, str(HERE / "ci/public-monitor-state.py"), "synth", str(path)],
                capture_output=True, text=True).returncode, 0)
            path.write_text(json.dumps({**source, "accountExpiryAlertedFor": "2027-01-10T09:26:20"}))
            rejected = subprocess.run(
                [sys.executable, str(HERE / "ci/public-monitor-state.py"), "synth", str(path)],
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(rejected.returncode, 0)
            self.assertEqual(rejected.stderr.strip(), "monitor_state=invalid")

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
    def run_probe(self, tmp, check_results, env=None, contract_results=None, extra_args=None):
        with mock.patch.object(probe, "deploy_production_active", return_value=False), \
             mock.patch.object(probe, "run_checks", return_value=check_results), \
             mock.patch.object(probe, "run_contract_checks", return_value=contract_results or []), \
             mock.patch.object(probe, "send_company_ops_alert") as send:
            code = probe.main(["--state-file", str(Path(tmp) / "state.json"), *(extra_args or [])], env=env or {}, now=NOW)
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
                 mock.patch.object(probe, "run_contract_checks", return_value=[]), \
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
                 mock.patch.object(probe, "run_contract_checks", return_value=[]), \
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
        self.assertIn("OnCalendar=*-*-* *:07/15:00", timer)
        self.assertIn("Persistent=true", timer)
        self.assertIn("Unit=sck-production-probe.service", timer)


class ContractCadenceTests(unittest.TestCase):
    def test_contract_due_logic(self):
        self.assertTrue(probe.contract_due({"lastRunAt": None}, NOW))
        self.assertTrue(probe.contract_due({}, NOW))
        self.assertTrue(probe.contract_due({"lastRunAt": "broken"}, NOW))
        recent = {"lastRunAt": probe.iso_now(NOW - dt.timedelta(seconds=100))}
        self.assertFalse(probe.contract_due(recent, NOW))
        old = {"lastRunAt": probe.iso_now(NOW - dt.timedelta(seconds=probe.CONTRACT_INTERVAL_SECONDS + 1))}
        self.assertTrue(probe.contract_due(old, NOW))

    def test_contract_skipped_within_interval_and_state_survives_roundtrip(self):
        with tempfile.TemporaryDirectory() as tmp:
            with mock.patch.object(probe, "deploy_production_active", return_value=False), \
                 mock.patch.object(probe, "run_checks", return_value=[result("app-health")]), \
                 mock.patch.object(probe, "run_contract_checks", return_value=[result("contract-x")]) as contracts, \
                 mock.patch.object(probe, "send_company_ops_alert"):
                probe.main(["--state-file", str(Path(tmp) / "state.json")], env={}, now=NOW)
                self.assertEqual(contracts.call_count, 1)
                # 同一 30 分钟窗口内的第二轮：契约检查跳过，可用性照常。
                probe.main(["--state-file", str(Path(tmp) / "state.json")], env={}, now=NOW + dt.timedelta(minutes=5))
                self.assertEqual(contracts.call_count, 1)
                probe.main(["--state-file", str(Path(tmp) / "state.json")], env={}, now=NOW + dt.timedelta(minutes=31))
                self.assertEqual(contracts.call_count, 2)
            loaded = probe.read_state(Path(tmp) / "state.json")
            self.assertIn("contract", loaded)
            self.assertIsNotNone(loaded["contract"]["lastRunAt"])


class ContractIncidentTests(unittest.TestCase):
    def run_probe(self, tmp, contract_results, availability=None):
        with mock.patch.object(probe, "deploy_production_active", return_value=False), \
             mock.patch.object(probe, "run_checks", return_value=availability or [result("app-health")]), \
             mock.patch.object(probe, "run_contract_checks", return_value=contract_results), \
             mock.patch.object(probe, "send_company_ops_alert") as send:
            code = probe.main([
                "--state-file", str(Path(tmp) / "state.json"),
                "--contract-interval-seconds", "0",
            ], env={}, now=NOW)
        return code, send, probe.read_state(Path(tmp) / "state.json")

    def test_contract_failure_opens_contract_incident_with_distinct_key_and_title(self):
        with tempfile.TemporaryDirectory() as tmp:
            failing = [result("contract-meeting-guest-auth", False, "HTTP 200，期望 401/403")]
            self.run_probe(tmp, failing)
            code, send, state = self.run_probe(tmp, failing)
            self.assertEqual(code, 0)
            send.assert_called_once()
            alert = send.call_args.args[0]
            # 告警文案区分「契约回归」与「可用性」：契约 incident 用独立 key 与标题。
            self.assertEqual(alert["key"], probe.CONTRACT_INCIDENT_KEY)
            self.assertNotEqual(alert["key"], probe.INCIDENT_KEY)
            self.assertIn("契约回归", alert["title"])
            self.assertNotIn("可用性", alert["title"])
            self.assertTrue(state["contract"]["incidentOpen"])
            self.assertEqual(state["contract"]["consecutiveFailures"], 2)
            # 可用性状态机不受契约失败影响。
            self.assertEqual(state["consecutiveFailures"], 0)
            self.assertFalse(state["incidentOpen"])

            code, send, state = self.run_probe(tmp, [result("contract-meeting-guest-auth")])
            send.assert_called_once()
            recovery = send.call_args.args[0]
            self.assertIn("契约", recovery["title"])
            self.assertIn(":recovery:", recovery["key"])
            self.assertTrue(recovery["key"].startswith(probe.CONTRACT_INCIDENT_KEY))
            self.assertFalse(state["contract"]["incidentOpen"])

    def test_availability_incident_key_and_title_carry_availability_label(self):
        alert = probe.build_incident_alert([result("app-health", False, "x")], {"consecutiveFailures": 2}, NOW)
        self.assertEqual(alert["key"], probe.INCIDENT_KEY)
        self.assertIn("可用性", alert["title"])


class ContractFixtureServerTests(unittest.TestCase):
    """失败→告警演练：本地假端点，不打生产。健康面全过；破坏任一契约后状态机开 incident。"""

    def start_fixture(self, broken=None):
        import http.server
        import threading

        repo_root = HERE.parent
        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def send_bytes(self, status, body, headers=None, content_type="application/json"):
                self.send_response(status)
                for key, value in (headers or {}).items():
                    self.send_header(key, value)
                self.send_header("Content-Type", content_type)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self):
                base = f"http://127.0.0.1:{self.server.server_address[1]}"
                if self.path == "/api/ops/mcp":
                    if broken == "ops-mcp-auth":
                        return self.send_bytes(200, b"{}")
                    metadata = f'{base}/api/ops/.well-known/oauth-protected-resource'
                    return self.send_bytes(401, b"{}", {"WWW-Authenticate": f'Bearer resource_metadata="{metadata}"'})
                if self.path == "/api/ops/.well-known/oauth-protected-resource":
                    payload = {"resource": f"{base}/api/ops/mcp", "authorization_servers": [base], "scopes_supported": ["openid"]}
                    return self.send_bytes(200, json.dumps(payload).encode())
                if self.path == "/.well-known/oauth-authorization-server":
                    payload = {"issuer": base, "code_challenge_methods_supported": ["S256"]}
                    if broken == "idp-pkce":
                        payload["code_challenge_methods_supported"] = ["plain"]
                    return self.send_bytes(200, json.dumps(payload).encode())
                if self.path == "/api/content/contract":
                    return self.send_bytes(401, b"{}")
                if self.path.startswith("/api/claims-portal/") and self.path.endswith("/status"):
                    return self.send_bytes(200, json.dumps({"ok": True, "tokenStatus": "invalid"}).encode())
                if self.path.startswith("/claims-reconciliation/"):
                    name = self.path.rsplit("/", 1)[-1]
                    try:
                        body = (repo_root / "web" / "public" / "claims-reconciliation" / name).read_bytes()
                    except OSError:
                        return self.send_bytes(404, b"{}")
                    if broken == "xlsx-sha256" and name == "creditor-roster.xlsx":
                        body = body + b"tampered"
                    return self.send_bytes(200, body, content_type="application/octet-stream")
                if self.path == "/api/meeting/roster/session":
                    if broken == "meeting-guest":
                        return self.send_bytes(200, json.dumps({"sessions": []}).encode())
                    return self.send_bytes(401, b"{}")
                if self.path == "/health":
                    headers = {
                        "strict-transport-security": "max-age=31536000",
                        "content-security-policy-report-only": "default-src 'none'",
                    }
                    if broken == "acao-star":
                        headers["access-control-allow-origin"] = "*"
                    return self.send_bytes(200, b"{}", headers)
                path_only = self.path.split("?", 1)[0]
                query = self.path.split("?", 1)[1] if "?" in self.path else ""
                if path_only == "/silent-callback.html":
                    # Pages clean-URL 语义：.html 308 到无扩展名、查询串保留。
                    location = "/silent-callback" + (f"?{query}" if query else "")
                    return self.send_bytes(308, b"", {"Location": location}, content_type="text/html")
                if path_only == "/silent-callback":
                    if broken == "callback-wrong-landing":
                        # SPA 兜底：200 但不是回调页（无 oidc-client 契约标记）。
                        return self.send_bytes(200, b"<html><body>spa shell</body></html>", content_type="text/html")
                    body = b"<html><script>parent.postMessage({source:'oidc-client',url:location.href},'*')</script></html>"
                    headers = {
                        "cache-control": "no-store, no-transform",
                        "referrer-policy": "no-referrer",
                        "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; frame-ancestors 'self' https://www.maplayer.top",
                    }
                    if broken == "callback-weak-headers":
                        # 弱安全头：缺 no-transform、CSP 放外部 script 源、referrer 松懈。
                        headers = {
                            "cache-control": "no-store",
                            "referrer-policy": "strict-origin-when-cross-origin",
                            "content-security-policy": "default-src 'none'; script-src 'unsafe-inline' https://static.cloudflareinsights.com; frame-ancestors 'self'",
                        }
                    return self.send_bytes(200, body, headers, content_type="text/html")
                if self.path in ("/", "/zh/"):
                    return self.send_bytes(200, b"<html><title>fixture</title></html>", content_type="text/html")
                return self.send_bytes(404, b"{}")

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.shutdown)
        return server

    def run_main_against_fixture(self, tmp, server, extra=()):
        base = f"http://127.0.0.1:{server.server_address[1]}"
        argv = [
            "--state-file", str(Path(tmp) / "state.json"),
            "--app-base-url", base,
            "--marketing-base-url", base,
            "--idp-base-url", base,
            "--surreal-ws-url", "wss://unused.invalid/rpc",
            "--contract-interval-seconds", "0",
            *extra,
        ]
        with mock.patch.object(probe, "deploy_production_active", return_value=False), \
             mock.patch.object(probe, "run_checks", return_value=[result("app-health")]), \
             mock.patch.object(probe, "send_company_ops_alert") as send:
            code = probe.main(argv, env={}, now=NOW)
        return code, send, probe.read_state(Path(tmp) / "state.json")

    def test_healthy_fixture_passes_all_contract_checks(self):
        server = self.start_fixture()
        with tempfile.TemporaryDirectory() as tmp:
            with mock.patch.object(probe, "deploy_production_active", return_value=False), \
                 mock.patch.object(probe, "run_checks", return_value=[result("app-health")]):
                base = f"http://127.0.0.1:{server.server_address[1]}"
                targets = probe.ProbeTargets(base, base, "wss://unused.invalid/rpc")
                results = probe.run_contract_checks(targets, HERE.parent, base)
            failures = [f"{r.name}: {r.error}" for r in results if not r.ok]
            self.assertEqual(failures, [], msg="; ".join(failures))
            self.assertEqual(len(results), 12)

    def test_broken_meeting_guest_contract_escalates_to_contract_incident(self):
        # #557 回归演练：访客会议 API 未授权不再拒绝时，连续两轮后契约 incident 发出。
        server = self.start_fixture(broken="meeting-guest")
        with tempfile.TemporaryDirectory() as tmp:
            _, send_first, state_first = self.run_main_against_fixture(tmp, server)
            send_first.assert_not_called()
            self.assertEqual(state_first["contract"]["consecutiveFailures"], 1)
            _, send_second, state_second = self.run_main_against_fixture(tmp, server)
            send_second.assert_called_once()
            alert = send_second.call_args.args[0]
            self.assertEqual(alert["key"], probe.CONTRACT_INCIDENT_KEY)
            self.assertIn("契约回归", alert["title"])
            self.assertEqual(alert["detail"]["failures"], 1)
            self.assertTrue(state_second["contract"]["incidentOpen"])

    def test_each_broken_contract_is_detected_by_its_check(self):
        cases = {
            "ops-mcp-auth": "contract-ops-mcp-auth",
            "idp-pkce": "contract-idp-metadata",
            "xlsx-sha256": "contract-claims-template-creditor-roster",
            "acao-star": "contract-security-headers",
            "callback-wrong-landing": "contract-silent-callback-headers",
            "callback-weak-headers": "contract-silent-callback-headers",
        }
        for broken, expected_check in cases.items():
            with self.subTest(broken=broken):
                server = self.start_fixture(broken=broken)
                base = f"http://127.0.0.1:{server.server_address[1]}"
                targets = probe.ProbeTargets(base, base, "wss://unused.invalid/rpc")
                results = probe.run_contract_checks(targets, HERE.parent, base)
                by_name = {r.name: r for r in results}
                self.assertFalse(by_name[expected_check].ok, msg=f"{expected_check} 应检出 {broken}")
                others = [r.name for r in results if not r.ok and r.name != expected_check]
                self.assertEqual(others, [], msg=f"{broken} 不应误伤其他契约：{others}")


if __name__ == "__main__":
    unittest.main()
