import datetime
import importlib.util
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import urllib.error

HERE = Path(__file__).parent
spec = importlib.util.spec_from_file_location("sck_ops_alert", HERE / "sck-ops-alert.py")
alert = importlib.util.module_from_spec(spec)
spec.loader.exec_module(alert)

NOW = datetime.datetime(2026, 12, 5, tzinfo=datetime.timezone.utc)
UNIT = "surrealdb-offsite-backup.service"


class Response:
    def __init__(self, status, payload=None):
        self.status, self.payload = status, payload

    def read(self):
        return json.dumps(self.payload).encode()

    def __enter__(self):
        return self

    def __exit__(self, *_):
        return False


class Opener:
    def __init__(self, status=204, error=None):
        self.requests, self.status, self.error = [], status, error

    def open(self, request, timeout):
        self.requests.append((request, timeout))
        if self.error:
            raise self.error
        return Response(self.status)


class RpcOpener:
    def __init__(self, *replies):
        self.requests, self.replies = [], list(replies)

    def open(self, request, timeout):
        self.requests.append((request, timeout))
        reply = self.replies.pop(0)
        if isinstance(reply, Exception):
            raise reply
        if isinstance(reply, Response):
            return reply
        return Response(200, reply)


COMPANY_ENV = "OPS_ALERT_COMPANY_URL=https://company.example/\nOPS_ALERT_COMPANY_KEY=fixture-company-writer-key\n"


class OpsAlertTests(unittest.TestCase):
    def run_main(self, env_text, opener, *extra, unit=UNIT):
        with tempfile.TemporaryDirectory() as directory:
            env_file = Path(directory) / "server.env"
            env_file.write_text(env_text)
            with patch("sys.stderr", new_callable=io.StringIO) as stderr:
                code = alert.main(["--env-file", str(env_file), "--unit", unit, *extra], now=NOW, opener=opener,
                                  state_reader=lambda unit: {"Result": "exit-code", "ExecMainStatus": "1"},
                                  hostname=lambda: "fixture-host")
            return code, stderr.getvalue()

    def test_pages_guard_is_company_only_exact_destination_and_deduped_per_attempt(self):
        with tempfile.TemporaryDirectory() as tmp:
            env = Path(tmp) / "fixture.env"
            env.write_text(COMPANY_ENV + "OPS_ALERT_WEBHOOK_URL=https://never-send-to-this.invalid/\n")
            opener = RpcOpener({"result": "fixture"}, {"result": [{"status": "OK"}]})
            common = ["--env-file", str(env), "--deploy-state-dir", tmp, "--company-only", "--pages-guard",
                      "123456", "2", "a" * 40, "rolled_back_verified"]
            with patch("sys.stderr", new_callable=io.StringIO):
                self.assertEqual(alert.main(common, now=NOW, opener=opener), 0)
                self.assertEqual(alert.main(common, now=NOW, opener=opener), 0)
            self.assertEqual(len(opener.requests), 2)
            (signin, _), (report, _) = opener.requests
            self.assertEqual(json.loads(signin.data)["params"][0]["DB"], "main")
            self.assertEqual(report.get_header("Surreal-ns"), "company")
            self.assertEqual(report.full_url, "https://company.example/rpc")
            _, payload = json.loads(report.data)["params"]
            self.assertEqual(payload["key"], "production-app-pages-guard:123456:2")
            self.assertEqual(payload["severity"], "warning")
            self.assertEqual(payload["detail"], {
                "run_url": alert.RUN_URL + "123456", "attempt": "2", "target_sha": "a" * 40,
                "state": "rolled_back_verified",
            })

    def test_pages_propagation_expiry_is_distinct_and_preserves_manual_stop(self):
        live = alert.build_pages_guard_alert("123456", "2", "a" * 40, "propagation_timeout", NOW)
        recovery = alert.build_pages_guard_alert("123456", "2", "a" * 40, "rollback_propagation_timeout", NOW)
        self.assertIn("未自动回滚", live["title"])
        self.assertIn("恢复未确认", recovery["title"])
        self.assertEqual(live["detail"]["state"], "propagation_timeout")
        self.assertEqual(recovery["detail"]["state"], "rollback_propagation_timeout")
        self.assertEqual(live["key"], recovery["key"])

    def test_pages_guard_rejects_provider_text_wrong_destination_and_missing_company_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            env = Path(tmp) / "fixture.env"
            for suffix, flags, outcome, expected in [
                ("", [], "rollback_unverified", 2),
                ("", ["--company-only"], "provider-sensitive-content", 2),
                ("OPS_ALERT_COMPANY_DB=other\n", ["--company-only"], "rollback_unverified", 1),
            ]:
                env.write_text(COMPANY_ENV + suffix)
                opener = RpcOpener()
                with patch("sys.stderr", new_callable=io.StringIO) as log:
                    code = alert.main(["--env-file", str(env), "--deploy-state-dir", tmp, *flags,
                                       "--pages-guard", "123456", "2", "b" * 40, outcome],
                                      now=NOW, opener=opener)
                self.assertEqual(code, expected)
                self.assertEqual(opener.requests, [])
                self.assertNotIn("provider-sensitive-content", log.getvalue())

    def test_backup_check_only_delivers_sanitized_company_incident_for_known_pairs(self):
        expected_kinds = {"idp-d1", "surrealdb", "meeting", "monitor"}
        expected_categories = {"backup_failed", "receipt_missing", "receipt_invalid", "receipt_stale", "object_missing", "size_mismatch",
                               "digest_mismatch", "remote_unavailable", "config_invalid", "monitor_failed"}
        self.assertEqual(set(alert.BACKUP_KINDS), expected_kinds)
        self.assertEqual(set(alert.BACKUP_CATEGORIES), expected_categories)
        with tempfile.TemporaryDirectory() as tmp:
            env = Path(tmp) / "fixture.env"
            env.write_text(COMPANY_ENV + "OPS_ALERT_WEBHOOK_URL=https://not-for-backups.invalid/\n")
            for kind in expected_kinds:
                for category in expected_categories:
                    with self.subTest(kind=kind, category=category):
                        opener = RpcOpener({"result": "fixture"}, {"result": [{"status": "OK"}]})
                        with patch("sys.stderr", new_callable=io.StringIO):
                            code = alert.main(["--env-file", str(env), "--backup-check", kind, category], now=NOW,
                                              opener=opener, state_reader=self.fail, hostname=self.fail,
                                              journal_reader=self.fail)
                        self.assertEqual(code, 0)
                        (signin, _), (report, _) = opener.requests
                        self.assertEqual(report.full_url, "https://company.example/rpc")
                        self.assertEqual(json.loads(signin.data)["params"][0]["DB"], "main")
                        self.assertEqual(report.get_header("Surreal-ns"), "company")
                        query, payload = json.loads(report.data)["params"]
                        self.assertEqual(query, alert.REPORT_QUERY)
                        self.assertEqual(payload, {
                            "source": "surreal-ck-host", "key": f"backup-check:{kind}:{category}",
                            "severity": "critical", "title": f"备份巡检：{alert.BACKUP_KINDS[kind]}／{alert.BACKUP_CATEGORIES[category]}",
                            "detail": {"environment": "production"}, "occurred_at": "2026-12-05T00:00:00Z",
                        })

    def test_backup_check_rpc_rejection_never_falls_back_to_webhook(self):
        with tempfile.TemporaryDirectory() as tmp:
            env = Path(tmp) / "fixture.env"
            env.write_text(COMPANY_ENV + "OPS_ALERT_WEBHOOK_URL=https://not-for-backups.invalid/")
            opener = RpcOpener({"result": "fixture"}, {"error": {"message": "free-text-marker"}})
            with patch("sys.stderr", new_callable=io.StringIO) as log:
                code = alert.main(["--env-file", str(env), "--backup-check", "monitor", "remote_unavailable"],
                                  now=NOW, opener=opener)
            self.assertEqual(code, 1)
            self.assertEqual([r.full_url for r, _ in opener.requests], ["https://company.example/rpc"] * 2)
            self.assertNotIn("free-text-marker", log.getvalue())

    def test_backup_check_fails_closed_without_exact_destination_or_known_enum(self):
        with tempfile.TemporaryDirectory() as tmp:
            env = Path(tmp) / "fixture.env"
            for config, kind, category, expected in [
                ("OPS_ALERT_WEBHOOK_URL=https://not-for-backups.invalid/", "monitor", "monitor_failed", 1),
                (COMPANY_ENV + "OPS_ALERT_COMPANY_NS=other", "meeting", "object_missing", 1),
                (COMPANY_ENV + "OPS_ALERT_COMPANY_DB=other", "meeting", "object_missing", 1),
                (COMPANY_ENV, "free-text-marker", "object_missing", 2),
                (COMPANY_ENV, "meeting", "free-text-marker", 2),
            ]:
                with self.subTest(kind=kind, category=category, expected=expected):
                    env.write_text(config)
                    opener = RpcOpener()
                    with patch("sys.stderr", new_callable=io.StringIO) as log:
                        code = alert.main(["--env-file", str(env), "--company-only", "--backup-check", kind, category],
                                          now=NOW, opener=opener, state_reader=self.fail, hostname=self.fail,
                                          journal_reader=self.fail)
                    self.assertEqual(code, expected)
                    self.assertEqual(opener.requests, [])
                    self.assertNotIn("free-text-marker", log.getvalue())

    def test_journal_excerpt_masks_secrets_truncates_and_keeps_tail(self):
        payload = "\n".join([
            "first line",
            "filler one",
            "filler two",
            "sck-surrealdb-daily-backup: redaction placeholder outside permitted access key clauses",
            "export OPS_ALERT_COMPANY_KEY=supersecretvalue123",
            "Authorization: Bearer abc.def.ghi in header",
            "",
        ])
        def fake_run(command, **kwargs):
            class Result:
                stdout = payload
            return Result()
        with patch.object(alert.subprocess, "run", side_effect=fake_run):
            excerpt = alert.journal_excerpt(UNIT)
        self.assertIn("redaction placeholder outside permitted access key clauses", excerpt)
        self.assertNotIn("supersecretvalue123", excerpt)
        self.assertNotIn("abc.def.ghi", excerpt)
        self.assertIn("[masked]", excerpt)
        self.assertNotIn("first line", excerpt)
        self.assertLessEqual(len(excerpt), alert.EXCERPT_TOTAL_LIMIT)

    def test_journal_excerpt_failure_returns_empty(self):
        with patch.object(alert.subprocess, "run", side_effect=OSError("no journal")):
            self.assertEqual(alert.journal_excerpt(UNIT), "")

    def test_failed_unit_detail_carries_failure_excerpt(self):
        opener = Opener()
        with tempfile.TemporaryDirectory() as directory:
            env_file = Path(directory) / "server.env"
            env_file.write_text("OPS_ALERT_WEBHOOK_URL=https://alerts.example/hook\n")
            code = alert.main(["--env-file", str(env_file), "--unit", UNIT], now=NOW, opener=opener,
                              state_reader=lambda unit: {"Result": "exit-code", "ExecMainStatus": "1"},
                              hostname=lambda: "fixture-host",
                              journal_reader=lambda unit: "boom: transform exploded")
        self.assertEqual(code, 0)
        [(request, _)] = opener.requests
        detail = json.loads(request.data.decode())["detail"]
        self.assertEqual(detail["failure_excerpt"], "boom: transform exploded")

    def test_signature_matches_server_vector(self):
        self.assertEqual(
            alert.sign("fixture-ops-alert-secret", 1796428800, '{"key":"fixture"}'),
            "t=1796428800,v1=afcd8171748f1e3aee7cb92c3fcc3cbe65e89192809e17ed7c46575335667689",
        )

    def test_unconfigured_or_empty_url_is_noop(self):
        for env_text in ("FUNNEL_HASH_KEY=x\n", "OPS_ALERT_WEBHOOK_URL=\n", 'OPS_ALERT_WEBHOOK_URL=""\n'):
            opener = Opener()
            code, stderr = self.run_main(env_text, opener)
            self.assertEqual(code, 0)
            self.assertEqual(opener.requests, [])
            self.assertIn("未配置", stderr)

    def test_posts_signed_json_for_failed_unit(self):
        opener = Opener()
        code, _ = self.run_main(
            "# comment\nOPS_ALERT_WEBHOOK_URL='https://alerts.example/hook'\nexport OPS_ALERT_WEBHOOK_SECRET=fixture-ops-alert-secret\n",
            opener,
        )
        self.assertEqual(code, 0)
        [(request, timeout)] = opener.requests
        self.assertEqual((request.full_url, request.get_method(), timeout), ("https://alerts.example/hook", "POST", 10))
        body = request.data.decode()
        self.assertEqual(json.loads(body), {
            "key": f"host:fixture-host:systemd-failure:{UNIT}",
            "severity": "critical",
            "title": f"主机任务失败：{UNIT}",
            "detail": {"host": "fixture-host", "unit": UNIT, "Result": "exit-code", "ExecMainStatus": "1",
                       "journal": f"journalctl -u {UNIT} -n 200"},
            "source": "surreal-ck-host",
            "occurred_at": "2026-12-05T00:00:00Z",
        })
        self.assertEqual(request.get_header("Content-type"), "application/json")
        self.assertEqual(request.get_header("X-ops-alert-signature"), alert.sign("fixture-ops-alert-secret", int(NOW.timestamp()), body))

    def test_unsigned_without_secret(self):
        opener = Opener()
        self.assertEqual(self.run_main("OPS_ALERT_WEBHOOK_URL=https://alerts.example/hook\n", opener)[0], 0)
        self.assertIsNone(opener.requests[0][0].get_header("X-ops-alert-signature"))

    def test_send_failure_exits_nonzero_without_leaking_url(self):
        env_text = "OPS_ALERT_WEBHOOK_URL=https://alerts.example/secret-path\n"
        for opener, reason in (
            (Opener(error=urllib.error.HTTPError("https://alerts.example/secret-path", 500, "boom", {}, None)), "HTTP 500"),
            (Opener(error=urllib.error.URLError("refused")), "URLError"),
            (Opener(status=302), "RuntimeError"),
        ):
            code, stderr = self.run_main(env_text, opener)
            self.assertEqual(code, 1)
            self.assertIn(reason, stderr)
            self.assertNotIn("secret-path", stderr)

    def test_rejects_invalid_unit_and_scheme(self):
        with patch("sys.stderr", new_callable=io.StringIO):
            self.assertEqual(alert.main(["--unit", "bad unit;rm"], opener=Opener()), 2)
        self.assertEqual(self.run_main("OPS_ALERT_WEBHOOK_URL=file:///etc/passwd\n", Opener())[0], 1)

    def test_missing_env_file_fails(self):
        with patch("sys.stderr", new_callable=io.StringIO):
            self.assertEqual(alert.main(["--env-file", "/nonexistent/server.env", "--unit", UNIT], opener=Opener()), 1)

    def test_units_wire_backup_failure_to_alert_template(self):
        template = (HERE / "sck-ops-alert@.service").read_text()
        self.assertIn("Type=oneshot", template)
        self.assertIn("ExecStart=/usr/bin/python3 /usr/local/sbin/sck-ops-alert --env-file /etc/surreal-ck/server.env --unit %i", template)
        drop_in = (HERE / "surrealdb-offsite-backup.service.d" / "10-ops-alert.conf").read_text()
        self.assertIn("[Unit]\nOnFailure=sck-ops-alert@%n.service", drop_in)

    def test_delivery_timer_uses_non_root_read_only_backup_and_company_failure_unit(self):
        directory = HERE.parent / "delivery"
        unit = (directory / "surreal-ck-delivery-backup.service").read_text()
        timer = (directory / "surreal-ck-delivery-backup.timer").read_text()
        notifier = (directory / "surreal-ck-delivery-backup-alert.service").read_text()
        self.assertIn("\nUnit=surreal-ck-delivery-backup.service\n", timer)
        self.assertIn("\nPersistent=true\n", timer)
        self.assertIn("\nOnFailure=surreal-ck-delivery-backup-alert.service\n", unit)
        self.assertIn("\nUser=surreal-ck-delivery\n", unit)
        self.assertIn("\nReadOnlyPaths=/var/lib/surreal-ck-delivery\n", unit)
        self.assertIn("--unit surreal-ck-delivery-backup.service --company-only", notifier)

    def test_delivery_backup_failure_reports_to_company_only(self):
        unit = "surreal-ck-delivery-backup.service"
        env = COMPANY_ENV + "OPS_ALERT_WEBHOOK_URL=https://unused.example/hook\n"
        opener = RpcOpener({"id": 1, "result": "fixture-token"},
                           {"id": 1, "result": [{"status": "OK", "result": None}]})
        code, stderr = self.run_main(env, opener, "--company-only", unit=unit)
        self.assertEqual(code, 0)
        self.assertEqual(len(opener.requests), 2)
        request = opener.requests[1][0]
        self.assertEqual(request.full_url, "https://company.example/rpc")
        query, event = json.loads(request.data)["params"]
        self.assertEqual(query, alert.REPORT_QUERY)
        self.assertEqual(event["severity"], "critical")
        self.assertEqual(event["detail"]["unit"], unit)
        self.assertEqual(event["detail"]["Result"], "exit-code")
        self.assertNotIn("fixture-company-writer-key", stderr)
        self.assertNotIn("unused.example", stderr)

    def test_delivery_backup_notification_requires_company_configuration_and_never_falls_back(self):
        webhook = "OPS_ALERT_WEBHOOK_URL=https://unused.example/hook\n"
        opener = RpcOpener()
        self.assertEqual(self.run_main(webhook, opener, "--company-only")[0], 1)
        self.assertEqual(opener.requests, [])
        opener = RpcOpener({"id": 1, "error": {"message": "fixture-company-writer-key"}})
        code, stderr = self.run_main(COMPANY_ENV + webhook, opener, "--company-only")
        self.assertEqual(code, 1)
        self.assertEqual(len(opener.requests), 1)
        self.assertNotIn("fixture-company-writer-key", stderr)
        self.assertNotIn("unused.example", stderr)
        opener = RpcOpener({"id": 1, "result": "fixture-token"}, {"id": 1, "result": []})
        code, stderr = self.run_main(COMPANY_ENV, opener, "--company-only")
        self.assertEqual(code, 1)
        self.assertIn("ops_alert 写入失败", stderr)

    def test_company_exit_signs_in_then_reports_without_leaking_key(self):
        opener = RpcOpener({"id": 1, "result": "fixture-token"}, {"id": 1, "result": [{"status": "OK", "result": None}]})
        code, stderr = self.run_main(COMPANY_ENV + "OPS_ALERT_COMPANY_NS=\n", opener)
        self.assertEqual(code, 0)
        self.assertIn("已发送（company）", stderr)
        [(signin, timeout), (query, _)] = opener.requests
        self.assertEqual((signin.full_url, timeout), ("https://company.example/rpc", 10))
        self.assertEqual(json.loads(signin.data), {"id": 1, "method": "signin", "params": [
            {"NS": "company", "DB": "main", "AC": "ops_alert_writer", "key": "fixture-company-writer-key"}]})
        self.assertIsNone(signin.get_header("Authorization"))
        self.assertEqual(query.get_header("Authorization"), "Bearer fixture-token")
        self.assertEqual((query.get_header("Surreal-ns"), query.get_header("Surreal-db")), ("company", "main"))
        self.assertNotIn(b"fixture-company-writer-key", query.data)
        method, params = json.loads(query.data)["method"], json.loads(query.data)["params"]
        self.assertEqual((method, params[0]), ("query", alert.REPORT_QUERY))
        self.assertEqual(params[1]["source"], "surreal-ck-host")
        self.assertEqual(params[1]["key"], f"host:fixture-host:systemd-failure:{UNIT}")
        self.assertEqual(params[1]["occurred_at"], "2026-12-05T00:00:00Z")

    def test_company_and_webhook_exits_are_independent(self):
        opener = RpcOpener({"id": 1, "result": {"access": "fixture-access"}},
                           {"id": 1, "result": [{"status": "ERR", "result": "denied"}]}, Response(204))
        code, stderr = self.run_main(COMPANY_ENV + "OPS_ALERT_WEBHOOK_URL=https://alerts.example/hook\n", opener)
        self.assertEqual(code, 1)
        self.assertIn("告警发送失败（company）：ops_alert 写入失败", stderr)
        self.assertIn("已发送（webhook）", stderr)
        self.assertEqual(opener.requests[1][0].get_header("Authorization"), "Bearer fixture-access")
        self.assertEqual(opener.requests[2][0].full_url, "https://alerts.example/hook")

    def test_release_retries_then_deduplicates_and_preserves_safe_terminal_details(self):
        sha = "0123456789abcdef0123456789abcdef01234567"
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)
            env_file = path / "server.env"
            env_file.write_text(COMPANY_ENV + "OPS_ALERT_WEBHOOK_URL=https://alerts.example/hook\n")
            state = path / f"{sha[:7]}-ci123.state"
            state.write_text(f"state=failed\nsha={sha}\napproval_ref=deploy-production-123\n"
                             "note=fixture-secret\nalert_note=bridge_health_failed\n")
            argv = ["--env-file", str(env_file), "--deploy-state-dir", directory, "--company-only", "--release", "123", sha]
            denied = RpcOpener({"error": {"message": "fixture-company-writer-key"}})
            sent = RpcOpener({"result": "fixture-token"}, {"result": [{"status": "OK"}]})
            duplicate = RpcOpener()
            with patch("sys.stderr", new_callable=io.StringIO) as stderr:
                self.assertEqual(alert.main(argv, now=NOW, opener=denied), 1)
                self.assertEqual(alert.main(argv, now=NOW, opener=sent), 0)
                self.assertEqual(alert.main(argv, now=NOW, opener=duplicate), 0)
                self.assertNotIn("fixture-company-writer-key", stderr.getvalue())
            self.assertEqual(len(sent.requests), 2)
            self.assertEqual(duplicate.requests, [])
            report = sent.requests[1][0].data
            self.assertNotIn(b"fixture-secret", report)
            self.assertNotIn(b"fixture-company-writer-key", report)
            variables = json.loads(report)["params"][1]
            self.assertEqual(variables["key"], "production-origin-deploy:123")
            self.assertEqual(variables["severity"], "critical")
            self.assertEqual(variables["detail"], {
                "run_url": "https://github.com/MainListActivity/surreal_ck/actions/runs/123",
                "target_sha": sha, "state": "failed", "note": "bridge_health_failed",
            })

    def test_main_gap_alert_has_accurate_key_title_and_deduplicates_by_sha(self):
        sha = "abcdef0123456789abcdef0123456789abcdef01"
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)
            env_file = path / "server.env"
            env_file.write_text(COMPANY_ENV)
            argv = ["--env-file", str(env_file), "--deploy-state-dir", directory, "--company-only",
                    "--main-gap", "995", sha, "90"]
            opener = RpcOpener({"result": "fixture-token"}, {"result": [{"status": "OK"}]})
            duplicate = RpcOpener()
            with patch("sys.stderr", new_callable=io.StringIO):
                self.assertEqual(alert.main(argv, now=NOW, opener=opener), 0)
                self.assertEqual(alert.main(argv, now=NOW, opener=duplicate), 0)
            self.assertEqual(len(opener.requests), 2)
            self.assertEqual(duplicate.requests, [])
            variables = json.loads(opener.requests[1][0].data)["params"][1]
            self.assertEqual(variables["key"], f"production-main-head-gap:{sha}")
            self.assertEqual(variables["title"], "main 新提交 90 分钟未上线")
            self.assertEqual(variables["detail"]["state"], "main_head_not_live")
            self.assertEqual(variables["detail"]["note"], "main_head_not_same_or_ancestor_of_origin_release")

    def test_main_gap_rejects_invalid_parameters(self):
        sha = "abcdef0123456789abcdef0123456789abcdef01"
        for run_id, minutes in (("not-a-run", "90"), ("995", "0"), ("995", "1441")):
            with tempfile.TemporaryDirectory() as directory:
                env_file = Path(directory) / "server.env"
                env_file.write_text(COMPANY_ENV)
                with patch("sys.stderr", new_callable=io.StringIO):
                    code = alert.main(["--env-file", str(env_file), "--company-only", "--main-gap", run_id, sha, minutes],
                                      now=NOW, opener=RpcOpener())
                self.assertEqual(code, 2)

    def test_release_uses_job_failure_when_no_matching_terminal_state_exists(self):
        sha = "0123456789abcdef0123456789abcdef01234567"
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)
            detail = alert.build_deploy_alert("123", sha, path, NOW)["detail"]
            self.assertEqual((detail["state"], detail["note"]), ("job_failed", "origin_job_failed"))
            state = path / f"{sha[:7]}-ci123.state"
            state.write_text(f"sha={sha}\napproval_ref=deploy-production-123\n"
                             "state=rolled-back\nalert_note=previous_restored\n")
            detail = alert.build_deploy_alert("123", sha, path, NOW)["detail"]
            self.assertEqual((detail["state"], detail["note"]), ("rolled-back", "previous_restored"))

    def test_company_failures_exit_nonzero_without_secrets(self):
        for reply, reason in (
            ({"id": 1, "error": {"message": "bad key fixture-company-writer-key"}}, "signin 被拒绝"),
            ({"id": 1, "result": None}, "signin 未返回令牌"),
            (urllib.error.URLError("refused"), "URLError"),
        ):
            code, stderr = self.run_main(COMPANY_ENV, RpcOpener(reply))
            self.assertEqual(code, 1)
            self.assertIn(reason, stderr)
            self.assertNotIn("fixture-company-writer-key", stderr)
            self.assertNotIn("company.example", stderr)

    def test_company_partial_or_invalid_config_fails(self):
        for env_text in ("OPS_ALERT_COMPANY_URL=https://company.example\n",
                         "OPS_ALERT_COMPANY_KEY=fixture-company-writer-key\n",
                         COMPANY_ENV + "OPS_ALERT_COMPANY_DB=main;DROP\n",
                         "OPS_ALERT_COMPANY_URL=file:///x\nOPS_ALERT_COMPANY_KEY=fixture-company-writer-key\n"):
            opener = RpcOpener()
            self.assertEqual(self.run_main(env_text, opener)[0], 1)
            self.assertEqual(opener.requests, [])


if __name__ == "__main__":
    unittest.main()
