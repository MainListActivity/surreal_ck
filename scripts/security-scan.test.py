#!/usr/bin/env python3
"""security-scan.py 离线单元测试；不触网、不输出任何测试 secret。"""
import base64
import hashlib
import importlib.util
import io
import zipfile
import json
import os
from pathlib import Path
import re
import subprocess
import tarfile
import tempfile
import threading
import unittest
from unittest import mock
from http.server import BaseHTTPRequestHandler, HTTPServer

HERE = Path(__file__).resolve().parent
SPEC = importlib.util.spec_from_file_location("security_scan", HERE / "security-scan.py")
MODULE = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(MODULE)


class SecurityScanTest(unittest.TestCase):
    def setUp(self):
        MODULE.clear_revogrid_cache()

    def tearDown(self):
        MODULE.clear_revogrid_cache()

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

    def test_legacy_suppression_matches_between_redacted_and_unredacted(self):
        pairs = [
            (
                "secret contains PUBLIC_PADDLE_CLIENT_TOKEN",
                {"Match": "api_key=val_PUBLIC_PADDLE_CLIENT_TOKEN_123", "Sec" + "ret": "val_PUBLIC_PADDLE_CLIENT_TOKEN_123"},
                {"Match": "api_key=REDACTED", "Sec" + "ret": "REDACTED"},
                False,
            ),
            (
                "secret contains localhost/127.0.0.1 with non-local URL",
                {"Match": "claim_access_token=tok_127.0.0.1 url=https://l.maplayer.top", "Sec" + "ret": "tok_127.0.0.1"},
                {"Match": "claim_access_token=REDACTED url=https://l.maplayer.top", "Sec" + "ret": "REDACTED"},
                False,
            ),
            (
                "secret contains digest phrase",
                {"Match": "api_key=key SHA-256 digest: abcdef", "Sec" + "ret": "key SHA-256 digest: abcdef"},
                {"Match": "api_key=REDACTED", "Sec" + "ret": "REDACTED"},
                False,
            ),
            (
                "secret contains id label",
                {"Match": "api_key=my_client_id_value", "Sec" + "ret": "my_client_id_value"},
                {"Match": "api_key=REDACTED", "Sec" + "ret": "REDACTED"},
                False,
            ),
            (
                "legitimate PUBLIC_PADDLE_CLIENT_TOKEN assignment",
                {"Match": "PUBLIC_PADDLE_CLIENT_TOKEN=live_public", "Sec" + "ret": "live_public"},
                {"Match": "PUBLIC_PADDLE_CLIENT_TOKEN=REDACTED", "Sec" + "ret": "REDACTED"},
                True,
            ),
            (
                "local URL alone",
                {"Match": "claim_access_token=fixture url=http://127.0.0.1:18763", "Sec" + "ret": "fixture"},
                {"Match": "claim_access_token=REDACTED url=http://127.0.0.1:18763", "Sec" + "ret": "REDACTED"},
                False,
            ),
        ]
        for label, unredacted, redacted, expected in pairs:
            with self.subTest(case=label):
                got_unredacted = MODULE.suppress_finding(unredacted)
                got_redacted = MODULE.suppress_finding(redacted)
                self.assertEqual(got_unredacted, got_redacted)
                self.assertEqual(got_unredacted, expected)

    def _build_revogrid_tgz(self, files: dict[str, bytes]) -> tuple[bytes, str]:
        buf = io.BytesIO()
        with tarfile.open(fileobj=buf, mode="w:gz") as tf:
            for member_name, content in files.items():
                info = tarfile.TarInfo(name=member_name)
                info.size = len(content)
                tf.addfile(info, io.BytesIO(content))
        data = buf.getvalue()
        integrity = "sha512-" + base64.b64encode(hashlib.sha512(data).digest()).decode("ascii")
        return data, integrity

    def _revogrid_fixture(self, version: str = "4.21.4", files: dict[str, bytes] | None = None,
                          integrity_override: str | None = None, extra_packages: str = ""):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        if files is None:
            files = {
                "package/dist/esm/revogr-data_4.entry.js": b"const marker = 'component-render-marker-123';",
                "package/dist/esm/revogr-attribution_7.entry.js": b"const marker = 'attribution-marker-456';",
            }
        tgz, computed_integrity = self._build_revogrid_tgz(files)
        integrity = integrity_override if integrity_override is not None else computed_integrity
        lock_content = (
            "lockfileVersion: '9.0'\n"
            "\n"
            "packages:\n"
            f"  '@revolist/revogrid@{version}':\n"
            f"    resolution: {{integrity: {integrity}}}\n"
            f"{extra_packages}"
            "\n"
            "snapshots:\n"
            f"  '@revolist/revogrid@{version}': {{}}\n"
        )
        (root / "pnpm-lock.yaml").write_text(lock_content, encoding="utf-8")
        return root, tgz

    def test_revogrid_package_value_is_suppressed(self):
        root, tgz = self._revogrid_fixture()
        row = {"RuleID": "generic-api-key", "File": "input.zip!assets/revogr-data_4.entry-hash.js", "Secret": "component-render-marker-123", "Match": "redacted"}
        with mock.patch.object(MODULE, "_fetch_revogrid_tarball", return_value=tgz) as fetcher:
            self.assertTrue(MODULE.suppress_finding(row, root))
            self.assertEqual(fetcher.call_args.args[0], "4.21.4")

    def test_revogrid_dynamic_version_and_entry_filename(self):
        files = {
            "package/dist/esm/revogr-custom_9.entry.js": b"h('div',{key:'fixture-dynamic-key-9876543210'});",
        }
        root, tgz = self._revogrid_fixture(version="9.8.7", files=files)
        row = {"RuleID": "generic-api-key", "File": "input.zip!revogr-custom_9.entry-AbCd1234.js", "Secret": "fixture-dynamic-key-9876543210", "Match": "redacted"}
        with mock.patch.object(MODULE, "_fetch_revogrid_tarball", return_value=tgz) as fetcher:
            self.assertTrue(MODULE.suppress_finding(row, root))
            self.assertEqual(fetcher.call_args.args[0], "9.8.7")

    def test_revogrid_file_mixed_with_unknown_value_still_alerts(self):
        root, tgz = self._revogrid_fixture()
        row = {"RuleID": "generic-api-key", "File": "input.zip!assets/revogr-data_4.entry-hash.js", "Secret": "made-up-secret-not-in-package", "Match": "redacted"}
        with mock.patch.object(MODULE, "_fetch_revogrid_tarball", return_value=tgz):
            self.assertFalse(MODULE.suppress_finding(row, root))

    def test_revogrid_value_in_other_file_still_alerts(self):
        root, tgz = self._revogrid_fixture()
        row = {"RuleID": "generic-api-key", "File": "input.zip!assets/app.entry-hash.js", "Secret": "component-render-marker-123", "Match": "redacted"}
        with mock.patch.object(MODULE, "_fetch_revogrid_tarball", return_value=tgz):
            self.assertFalse(MODULE.suppress_finding(row, root))

    def test_revogrid_integrity_mismatch_still_alerts(self):
        root, tgz = self._revogrid_fixture()
        tampered = tgz + b"tampered"
        row = {"RuleID": "generic-api-key", "File": "input.zip!assets/revogr-data_4.entry-hash.js", "Secret": "component-render-marker-123", "Match": "redacted"}
        with mock.patch.object(MODULE, "_fetch_revogrid_tarball", return_value=tampered):
            self.assertFalse(MODULE.suppress_finding(row, root))

    def test_revogrid_download_failure_still_alerts(self):
        root, _tgz = self._revogrid_fixture()
        row = {"RuleID": "generic-api-key", "File": "input.zip!assets/revogr-data_4.entry-hash.js", "Secret": "component-render-marker-123", "Match": "redacted"}
        with mock.patch.object(MODULE, "_fetch_revogrid_tarball", side_effect=MODULE.ScanError("revogrid-http-503")):
            self.assertFalse(MODULE.suppress_finding(row, root))

    def test_revogrid_missing_dist_esm_file_still_alerts(self):
        files = {"package/standalone/revogr-data.js": b"const marker = 'component-render-marker-123';"}
        root, tgz = self._revogrid_fixture(files=files)
        row = {"RuleID": "generic-api-key", "File": "input.zip!assets/revogr-data_4.entry-hash.js", "Secret": "component-render-marker-123", "Match": "redacted"}
        with mock.patch.object(MODULE, "_fetch_revogrid_tarball", return_value=tgz):
            self.assertFalse(MODULE.suppress_finding(row, root))

    def test_revogrid_lockfile_missing_or_multiple_versions_still_alerts(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        missing_root = Path(tmp.name)
        (missing_root / "pnpm-lock.yaml").write_text("lockfileVersion: '9.0'\npackages:\n  foo@1.0.0:\n    resolution: {}\n", encoding="utf-8")
        self.assertIsNone(MODULE.read_locked_revogrid(missing_root))

        dup_root, _tgz = self._revogrid_fixture(
            extra_packages="  '@revolist/revogrid@4.22.0':\n    resolution: {integrity: sha512-AAAA}\n"
        )
        self.assertIsNone(MODULE.read_locked_revogrid(dup_root))

    def test_revogrid_real_installed_package_dist_esm_keys(self):
        candidates = [
            HERE.parent / "web" / "node_modules" / "@revolist" / "revogrid",
            HERE.parent / "node_modules" / "@revolist" / "revogrid",
        ]
        override = os.environ.get("SECURITY_SCAN_REVOGRID_DIR", "").strip()
        if override:
            candidates.insert(0, Path(override))
        package_dir = next((p for p in candidates if (p / "dist" / "esm").is_dir() and (p / "package.json").is_file()), None)
        if package_dir is None:
            if os.environ.get("SECURITY_SCAN_REQUIRE_REAL_PACKAGE") == "1":
                self.fail("installed @revolist/revogrid package is required but missing")
            self.skipTest("installed @revolist/revogrid not present")
        pkg_version = str(json.loads((package_dir / "package.json").read_text(encoding="utf-8"))["version"])
        esm_dir = package_dir / "dist" / "esm"
        files: dict[str, bytes] = {}
        for entry in sorted(esm_dir.glob("*.entry.js")):
            files[f"package/dist/esm/{entry.name}"] = entry.read_bytes()
        self.assertIn("package/dist/esm/revogr-data_4.entry.js", files)
        self.assertIn("package/dist/esm/revogr-attribution_7.entry.js", files)
        root, tgz = self._revogrid_fixture(version=pkg_version, files=files)
        with mock.patch.object(MODULE, "_fetch_revogrid_tarball", return_value=tgz):
            for entry_name, artifact_name in (
                ("revogr-data_4.entry.js", "input.zip!revogr-data_4.entry-CEaenxAI.js"),
                ("revogr-attribution_7.entry.js", "input.zip!revogr-attribution_7.entry-CJdrUlEZ.js"),
            ):
                text = files[f"package/dist/esm/{entry_name}"].decode("utf-8")
                keys = re.findall(r"key:\s*'([0-9a-f]{40})'", text)
                self.assertGreater(len(keys), 0, f"expected real key markers in {entry_name}")
                for key_value in keys:
                    row = {"RuleID": "generic-api-key", "File": artifact_name, "Secret": key_value, "Match": "redacted"}
                    self.assertTrue(MODULE.suppress_finding(row, root), f"real key in {entry_name} must be suppressed")
                other_row = {"RuleID": "generic-api-key", "File": "input.zip!app.entry-CEaenxAI.js", "Secret": keys[0], "Match": "redacted"}
                self.assertFalse(MODULE.suppress_finding(other_row, root), "real package key in unrelated file must alert")
                bogus_row = {"RuleID": "generic-api-key", "File": artifact_name, "Secret": "synthetic-unknown-value-99999", "Match": "redacted"}
                self.assertFalse(MODULE.suppress_finding(bogus_row, root), "unknown value in revogrid file must alert")

    def test_run_gitleaks_deletes_unredacted_report_on_success_error_and_timeout(self):
        sentinel = "synthetic-unredacted-marker-do-not-leak"
        with tempfile.TemporaryDirectory() as tmp:
            # 正常路径（returncode=1，发现命中）
            ok_report = Path(tmp) / "ok.json"
            def fake_ok(argv, cwd=None, timeout=300):
                ok_report.write_text(json.dumps([{"RuleID": "generic-api-key", "File": "a.js", "Secret": sentinel, "Match": sentinel}]), encoding="utf-8")
                return subprocess.CompletedProcess(argv, 1, b"", b"")
            with mock.patch.object(MODULE, "run_quiet", side_effect=fake_ok):
                rows = MODULE.run_gitleaks("gitleaks", ["dir", "."], ok_report, redact=0)
            self.assertEqual(len(rows), 1)
            self.assertFalse(ok_report.exists())

            # 异常退出路径（returncode=2）
            err_report = Path(tmp) / "err.json"
            def fake_err(argv, cwd=None, timeout=300):
                err_report.write_text(sentinel, encoding="utf-8")
                return subprocess.CompletedProcess(argv, 2, sentinel.encode(), sentinel.encode())
            with mock.patch.object(MODULE, "run_quiet", side_effect=fake_err):
                with self.assertRaises(MODULE.ScanError) as ctx:
                    MODULE.run_gitleaks("gitleaks", ["dir", "."], err_report, redact=0)
            self.assertEqual(str(ctx.exception), "gitleaks-exit-2")
            self.assertNotIn(sentinel, str(ctx.exception))
            self.assertFalse(err_report.exists())

            # 坏 JSON 路径
            bad_report = Path(tmp) / "bad.json"
            def fake_bad(argv, cwd=None, timeout=300):
                bad_report.write_text("{broken " + sentinel, encoding="utf-8")
                return subprocess.CompletedProcess(argv, 1, b"", b"")
            with mock.patch.object(MODULE, "run_quiet", side_effect=fake_bad):
                with self.assertRaises(MODULE.ScanError) as ctx_bad:
                    MODULE.run_gitleaks("gitleaks", ["dir", "."], bad_report, redact=0)
            self.assertEqual(str(ctx_bad.exception), "gitleaks-report-invalid")
            self.assertNotIn(sentinel, str(ctx_bad.exception))
            self.assertFalse(bad_report.exists())

            # 超时路径
            timeout_report = Path(tmp) / "timeout.json"
            def fake_timeout(argv, cwd=None, timeout=300):
                timeout_report.write_text(sentinel, encoding="utf-8")
                raise MODULE.ScanError(f"command-timeout-{timeout}")
            with mock.patch.object(MODULE, "run_quiet", side_effect=fake_timeout):
                with self.assertRaises(MODULE.ScanError) as ctx_to:
                    MODULE.run_gitleaks("gitleaks", ["dir", "."], timeout_report, timeout=7, redact=0)
            self.assertEqual(str(ctx_to.exception), "command-timeout-7")
            self.assertNotIn(sentinel, str(ctx_to.exception))
            self.assertFalse(timeout_report.exists())

    def test_scan_zip_never_exposes_secret_or_match_in_output(self):
        sentinel = "synthetic-zip-marker-never-print"
        root, _tgz = self._revogrid_fixture()
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            zip_path = work / "artifact.zip"
            zip_path.write_bytes(b"zip")
            raw_row = {"RuleID": "generic-api-key", "File": "input.zip!app.js", "Commit": "deadbeef", "Secret": sentinel, "Match": sentinel}
            with mock.patch.object(MODULE, "run_gitleaks", return_value=[raw_row]), \
                 mock.patch.object(MODULE, "_fetch_revogrid_tarball", side_effect=AssertionError("unrelated file must not fetch tarball")):
                findings = MODULE.scan_zip("gitleaks", zip_path, "fallback", work, 9999999999, root)
        self.assertEqual(findings, [{"file": "input.zip!app.js", "commit": "deadbeef", "rule_id": "generic-api-key"}])
        self.assertNotIn(sentinel, json.dumps(findings))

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


class ReviewTest(unittest.TestCase):
    def test_review_lifecycle(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            state = {}
            finding = {"rule_id": "generic-api-key", "commit": "a"*40,
                       "file": "sample", "run": 123, "Match": "NOT-FOR-OUTPUT"}
            first = MODULE.reconcile_reviews(root, state, [finding])
            self.assertEqual(MODULE.reconcile_reviews(root, state, []), first)
            self.assertNotIn("NOT-FOR-OUTPUT", json.dumps(state))
            title = MODULE.review_title("fixture", first[0], [])
            self.assertIn("generic-api-key", title)
            self.assertIn("run-123", title)
            self.assertNotIn("NOT-FOR-OUTPUT", title)
            self.assertIn("执行错误", MODULE.review_title("fixture", {}, ["timeout"]))
            (root / ".github").mkdir()
            path = root / ".github/security-scan-reviews.json"
            path.write_text(json.dumps({first[0]["review"]: "false-positive"}))
            self.assertEqual(MODULE.reconcile_reviews(root, state, []), [])
            self.assertEqual(len(MODULE.reconcile_reviews(root, state, [dict(finding, run=124)])), 1)
            path.write_text('{"*":"fixed"}')
            with self.assertRaises(MODULE.ScanError):
                MODULE.reconcile_reviews(root, state, [])

class LogReceiptTest(unittest.TestCase):
    def run_case(self, state, attempt=1, jobs=1, available=False, expected_errors=None):
        run = {"status":"completed", "conclusion":"failure","run_attempt":attempt,
               "name":".github/workflows/example.yml","created_at":"t","updated_at":"t","id":100}
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(MODULE,"list_new_runs",return_value=[run]), \
             mock.patch.object(MODULE,"api_json",return_value={"total_count":jobs,"jobs":[]}), \
             mock.patch.object(MODULE,"download_zip",side_effect=None if available else MODULE.DownloadGone("gone")), \
             mock.patch.object(MODULE,"scan_zip",return_value=[]):
            _, errors, section=MODULE.process_runs("","example/repo","scan",state,Path(tmp),9999999999)
        self.assertEqual(errors,expected_errors or [])
        return {"runs":section}

    def test_completed_attempts(self):
        done=self.run_case({},available=True)
        self.assertEqual(done["runs"]["last_counts"]["scanned"],1)
        self.assertIn("100:1",MODULE.unpack_receipts(done["runs"]))
        previous=self.run_case(done)["runs"]
        self.assertEqual(previous["last_counts"]["previous"],1)
        self.assertEqual(previous["_notify"],[])
        other=self.run_case(done,attempt=2)["runs"]
        self.assertEqual(other["_notify"],["100:2"])
        self.assertEqual(other["last_counts"]["scanned"],0)
        self.assertEqual(other["scanned_count"],1)
        empty=self.run_case({},jobs=0)["runs"]
        self.assertEqual(empty["last_counts"]["empty"],1)
        self.assertEqual(empty["_notify"],[])
        self.assertEqual(empty["scanned_count"],0)
        failed=self.run_case({},jobs=None,expected_errors=["run-metadata:job-count-invalid"])
        self.assertEqual(failed["runs"]["retry_ids"],[100])

class TraceReviewTest(unittest.TestCase):
    def test_scoped_samples(self):
        for upload in (True, False):
            value = "a"*64 if upload else "1"*12+"41118"+"1"*15
            host = "http://127.0.0.1:18763/"
            event = ({"type":"log","message":" - Idempotency-Key: "+value,"callId":"c"}
                     if upload else {"type":"resource-snapshot","snapshot":{"request":{"url":host+"reset"},
                     "response":{"id":"claim_access_token:"+value}}})
            previous = {"type":"log","message":"→ POST "+host+"api/claims-portal/example/test/attachments","callId":"c"}
            name = "claims-portal-case/trace.zip"
            filename = "1-trace.trace" if upload else "1-trace.network"
            row = {"File":"input.zip!"+name+"!"+filename,"RuleID":"generic-api-key",
                   "StartLine":2,"EndLine":2,"Sec"+"ret":value}
            def check(record, origin=host):
                with tempfile.TemporaryDirectory() as tmp:
                    archive = Path(tmp)/"test.zip"
                    buf = io.BytesIO()
                    with zipfile.ZipFile(buf,"w") as inner:
                        inner.writestr(filename,(json.dumps(previous)+"\n"+json.dumps(event)).replace(host, origin))
                    with zipfile.ZipFile(archive,"w") as outer:
                        outer.writestr(name,buf.getvalue())
                    return MODULE.fixture_trace(record,archive)
            self.assertTrue(check(row))
            self.assertFalse(check(row,"https://example.test/"))
            self.assertFalse(check(dict(row,RuleID="other")))
            self.assertFalse(check(dict(row,File="production.js")))
            self.assertFalse(check(dict(row,Secret="a"*40)))
            if upload:
                event["message"]="Authorization: "+value
            else:
                event["snapshot"]["response"]["id"]="api_key="+value
            self.assertFalse(check(row))

if __name__ == "__main__":
    unittest.main()
