#!/usr/bin/env python3
"""security-scan.py 离线单元测试；不触网、不输出任何测试 secret。"""
import importlib.util
import os
from pathlib import Path
import unittest
from unittest import mock
import json
import threading
import tempfile
from http.server import BaseHTTPRequestHandler, HTTPServer

HERE = Path(__file__).resolve().parent
SPEC = importlib.util.spec_from_file_location("security_scan", HERE / "security-scan.py")
MODULE = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(MODULE)


class SecurityScanTest(unittest.TestCase):
    def test_public_finding_only_file_commit_rule(self):
        row = {
            "File": "input.zip!trace.network",
            "Commit": "abc123",
            "RuleID": "generic-api-key",
            "Sec" + "ret": "fixture-value",
            "Match": "token=fixture-value",
        }
        public = MODULE.public_finding(row, "fallback")
        self.assertEqual(set(public), {"file", "commit", "rule_id"})
        encoded = str(public)
        self.assertNotIn("fixture-value", encoded)
        self.assertEqual(public["commit"], "abc123")

    def test_targeted_false_positive_suppression(self):
        cases = [
            {"Match": "PUBLIC_PADDLE_CLIENT_TOKEN=live_public", "Sec" + "ret": "live_public"},
            {"Match": "claim_access_token=fixture url=http://127.0.0.1:18763", "Sec" + "ret": "fixture"},
            {"Match": "key SHA-256 digest: deadbeef", "Sec" + "ret": "deadbeef"},
            {"Match": "client_id=uuid", "Sec" + "ret": "123e4567-e89b-12d3-a456-426614174000"},
            {"Match": "REGISTRATION_TOKENS_KV_ID=uuid", "Sec" + "ret": "123e4567-e89b-12d3-a456-426614174000"},
            {"Match": "REGISTRATION_TOKENS_KV_ID=0123456789abcdef0123456789abcdef", "Sec" + "ret": "abcdef12"},
        ]
        for row in cases:
            with self.subTest(row=row["Match"]):
                self.assertTrue(MODULE.suppress_finding(row))

    def test_uuid_secret_without_public_identifier_context_is_not_suppressed(self):
        row = {"Match": "api_key=uuid", "Sec" + "ret": "123e4567-e89b-12d3-a456-426614174000"}
        self.assertFalse(MODULE.suppress_finding(row))

    def test_claim_fixture_without_localhost_is_not_suppressed(self):
        row = {"Match": "claim_access_token=fixture url=https://l.maplayer.top", "Sec" + "ret": "fixture"}
        self.assertFalse(MODULE.suppress_finding(row))

    def _revogrid_fixture(self):
        root = Path(tempfile.mkdtemp())
        package = root / "node_modules" / "@revolist" / "revogrid" / "standalone"
        package.mkdir(parents=True)
        (root / "pnpm-lock.yaml").write_text("  '@revolist/revogrid@4.21.4':\n    resolution: {}\n", encoding="utf-8")
        (package.parent / "package.json").write_text(json.dumps({"version": "4.21.4"}), encoding="utf-8")
        (package / "revogr-data.js").write_text("const marker = 'component-render-marker-123';", encoding="utf-8")
        (package / "revogr-attribution.js").write_text("const marker = 'attribution-marker-456';", encoding="utf-8")
        return root

    def test_revogrid_package_value_is_suppressed(self):
        root = self._revogrid_fixture()
        row = {"RuleID": "generic-api-key", "File": "input.zip!assets/revogr-data_4.entry-hash.js", "Secret": "component-render-marker-123", "Match": "redacted"}
        self.assertTrue(MODULE.suppress_finding(row, root))

    def test_revogrid_file_mixed_with_unknown_value_still_alerts(self):
        root = self._revogrid_fixture()
        row = {"RuleID": "generic-api-key", "File": "input.zip!assets/revogr-data_4.entry-hash.js", "Secret": "made-up-secret-not-in-package", "Match": "redacted"}
        self.assertFalse(MODULE.suppress_finding(row, root))

    def test_revogrid_value_in_other_file_still_alerts(self):
        root = self._revogrid_fixture()
        row = {"RuleID": "generic-api-key", "File": "input.zip!assets/app.entry-hash.js", "Secret": "component-render-marker-123", "Match": "redacted"}
        self.assertFalse(MODULE.suppress_finding(row, root))

    def test_revogrid_unreadable_package_source_still_alerts(self):
        root = self._revogrid_fixture()
        (root / "node_modules" / "@revolist" / "revogrid" / "standalone" / "revogr-data.js").unlink()
        row = {"RuleID": "generic-api-key", "File": "input.zip!assets/revogr-data_4.entry-hash.js", "Secret": "component-render-marker-123", "Match": "redacted"}
        self.assertFalse(MODULE.suppress_finding(row, root))

    def test_retry_ids_are_bounded_sorted_ints(self):
        section = {"retry_ids": ["3", "1", "bad", 2, 2]}
        self.assertEqual(MODULE.retry_entries(section), [1, 2, 3])

    def test_ops_alert_uses_numeric_detail_and_never_logs_secret(self):
        calls = []

        def fake_rpc(url, headers, method, params):
            calls.append((method, params, headers))
            if method == "signin":
                return "fixture-session"
            return [{"status": "OK"}]

        with mock.patch.dict(os.environ, {
            "OPS_ALERT_COMPANY_URL": "https://company.example",
            "OPS_ALERT_COMPANY_KEY": "zzzz",
        }, clear=False), mock.patch.object(MODULE, "rpc_request", side_effect=fake_rpc):
            MODULE.send_ops_alert("MainListActivity/ma_hono", [{"file": "f", "commit": "c", "rule_id": "r"}], ["artifact:x"])

        query = calls[1][1]
        variables = query[1]
        self.assertEqual(variables["source"], "surreal-ck-host")
        self.assertEqual(set(variables["detail"]), {"count", "failures", "attempts", "exitCode"})
        self.assertTrue(all(isinstance(value, int) for value in variables["detail"].values()))
        self.assertNotIn("zzzz", str(variables))
        self.assertNotIn("zzzz", str(calls[1][2]))

    def test_in_progress_run_log_is_retried_until_completed(self):
        state = {"runs": {"cursor_id": 100, "retry_ids": [], "permanent_gap_ids": []}}
        run = {"id": 101, "head_sha": "abc", "status": "in_progress", "conclusion": None}
        with mock.patch.object(MODULE, "list_new_runs", return_value=[run]),              mock.patch.object(MODULE, "download_zip", side_effect=AssertionError("must not download incomplete logs")),              mock.patch.object(MODULE, "scan_zip", side_effect=AssertionError("must not scan")):
            with tempfile.TemporaryDirectory() as tmp:
                findings, errors, section = MODULE.process_runs("token", "MainListActivity/ma_hono", "gitleaks", state, Path(tmp), 9999999999)
        self.assertEqual(findings, [])
        self.assertEqual(errors, [])
        self.assertEqual(section["retry_ids"], [101])
        self.assertEqual(section["permanent_gap_ids"], [])

    def test_retry_run_fetches_live_metadata_and_does_not_scan_incomplete_logs(self):
        state = {"runs": {"cursor_id": 200, "retry_ids": [101], "permanent_gap_ids": []}}
        with mock.patch.object(MODULE, "list_new_runs", return_value=[]), \
             mock.patch.object(MODULE, "api_json", return_value={"id": 101, "head_sha": "abc", "status": "in_progress", "conclusion": None}), \
             mock.patch.object(MODULE, "download_zip", side_effect=AssertionError("must not download incomplete retry logs")):
            with tempfile.TemporaryDirectory() as tmp:
                findings, errors, section = MODULE.process_runs("token", "MainListActivity/ma_hono", "gitleaks", state, Path(tmp), 9999999999)
        self.assertEqual(findings, [])
        self.assertEqual(errors, [])
        self.assertEqual(section["retry_ids"], [101])

    def test_scan_deadline_keeps_unprocessed_window_in_retry(self):
        state = {"runs": {"cursor_id": 100, "retry_ids": [], "permanent_gap_ids": []}}
        run = {"id": 101, "head_sha": "abc", "status": "completed", "conclusion": "success"}
        with mock.patch.object(MODULE, "list_new_runs", return_value=[run]),              mock.patch.object(MODULE, "download_zip", side_effect=AssertionError("must not download")):
            with tempfile.TemporaryDirectory() as tmp:
                findings, errors, section = MODULE.process_runs("token", "MainListActivity/ma_hono", "gitleaks", state, Path(tmp), 0)
        self.assertEqual(findings, [])
        self.assertIn("run-scan-deadline", errors)
        self.assertEqual(section["cursor_id"], 100)
        self.assertEqual(section["retry_ids"], [101])

    def test_completed_run_success_advances_cursor_and_clears_retry(self):
        state = {"runs": {"cursor_id": 100, "retry_ids": [], "permanent_gap_ids": []}}
        run = {"id": 101, "head_sha": "abc", "status": "completed", "conclusion": "success"}
        def fake_download(_token, _url, dest):
            dest.write_bytes(b"zip")
        with mock.patch.object(MODULE, "list_new_runs", return_value=[run]),              mock.patch.object(MODULE, "download_zip", side_effect=fake_download),              mock.patch.object(MODULE, "scan_zip", return_value=[]):
            with tempfile.TemporaryDirectory() as tmp:
                findings, errors, section = MODULE.process_runs("token", "MainListActivity/ma_hono", "gitleaks", state, Path(tmp), 9999999999)
        self.assertEqual((findings, errors), ([], []))
        self.assertEqual(section["cursor_id"], 101)
        self.assertEqual(section["retry_ids"], [])

    def test_expired_artifact_is_recorded_as_permanent_gap_not_silently_skipped(self):
        state = {"artifacts": {"cursor_id": 100, "retry_ids": [], "permanent_gap_ids": []}}
        artifact = {"id": 101, "expired": True, "workflow_run": {"head_sha": "abc"}, "expires_at": "2026-12-15T00:00:00Z"}
        with mock.patch.object(MODULE, "list_new_artifacts", return_value=[artifact]),              mock.patch.object(MODULE, "download_zip", side_effect=AssertionError("must not download expired artifact")):
            with tempfile.TemporaryDirectory() as tmp:
                findings, errors, section = MODULE.process_artifacts("token", "MainListActivity/ma_hono", "gitleaks", state, Path(tmp), 9999999999)
        self.assertEqual(findings, [])
        self.assertEqual(errors, ["artifact-expired"])
        self.assertEqual(section["cursor_id"], 101)
        self.assertEqual(section["permanent_gap_ids"], [101])
        self.assertEqual(section["retry_ids"], [])

    def test_ops_alert_rpc_end_to_end_shape(self):
        seen = []

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                length = int(self.headers.get("content-length") or 0)
                body = json.loads(self.rfile.read(length).decode())
                seen.append(body)
                result = "fixture-session" if body["method"] == "signin" else [{"status": "OK"}]
                payload = json.dumps({"result": result}).encode()
                self.send_response(200)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            def log_message(self, *_args):
                pass

        server = HTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with mock.patch.dict(os.environ, {
                "OPS_ALERT_COMPANY_URL": f"http://127.0.0.1:{server.server_port}",
                "OPS_ALERT_COMPANY_KEY": "zzzz",
            }, clear=False):
                MODULE.send_ops_alert("MainListActivity/ma_hono", [], ["dependency-gate-exit-1"])
        finally:
            server.shutdown()
            server.server_close()
        self.assertEqual([call["method"] for call in seen], ["signin", "query"])
        self.assertNotIn("zzzz", str(seen[1]))


if __name__ == "__main__":
    unittest.main()
