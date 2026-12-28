"""sck-test-subject-expiry 单测：续期仅限保护名单，事务失败不得误报 renewed。"""
import contextlib
import datetime as dt
import importlib.util
from importlib.machinery import SourceFileLoader
import io
import json
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

HERE = Path(__file__).parent
spec = importlib.util.spec_from_loader("sck_test_subject_expiry", SourceFileLoader("sck_test_subject_expiry", str(HERE / "sck-test-subject-expiry")))
helper = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = helper
spec.loader.exec_module(helper)

EMAIL = "qa-synth-monitor@qa.maplayer.top"
NOW_PLUS_30 = (dt.datetime.now(dt.timezone.utc) + dt.timedelta(days=30)).isoformat(timespec="milliseconds").replace("+00:00", "Z")


class FakeSurrealHandler(BaseHTTPRequestHandler):
    def do_POST(self):
        length = int(self.headers.get("content-length", "0"))
        sql = self.rfile.read(length).decode("utf-8")
        self.server.seen.append(sql)  # type: ignore[attr-defined]
        if sql.startswith("BEGIN TRANSACTION"):
            if self.server.fail_renew:  # type: ignore[attr-defined]
                payload = [
                    {"status": "OK", "result": None},
                    {"status": "ERR", "result": "renew_claim_blocked"},
                ]
            else:
                payload = [
                    {"status": "OK", "result": None},
                    {"status": "OK", "result": None},
                    {"status": "OK", "result": None},
                    {"status": "OK", "result": []},
                    {"status": "OK", "result": None},
                    {"status": "OK", "result": [{"expires_at": getattr(self.server, "renew_date", NOW_PLUS_30)}]},
                ]
        else:
            payload = [{"status": "OK", "result": [{"expires_at": getattr(self.server, "date", "2026-12-20T00:00:00.000Z")}]}]
        body = json.dumps(payload).encode("utf-8")
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, _format, *_args):
        pass


class HelperTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = Path(self.tmp.name)
        (root / "db.env").write_text("SURREAL_USER=root\nSURREAL_PASS=root\n", encoding="utf-8")
        (root / "server.env").write_text(f"TEST_KIT_PROTECTED_EMAILS={EMAIL}\n", encoding="utf-8")
        self.old_db_env = helper.DB_ENV_PATH
        self.old_server_env = helper.SERVER_ENV_PATH
        helper.DB_ENV_PATH = str(root / "db.env")
        helper.SERVER_ENV_PATH = str(root / "server.env")
        self.addCleanup(self.restore_paths)
        self.httpd = HTTPServer(("127.0.0.1", 0), FakeSurrealHandler)
        self.httpd.seen = []  # type: ignore[attr-defined]
        self.httpd.fail_renew = False  # type: ignore[attr-defined]
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()
        self.addCleanup(self.httpd.shutdown)
        self.addCleanup(self.httpd.server_close)
        port = self.httpd.server_address[1]
        self.old_urlopen = helper.urllib.request.urlopen
        real_urlopen = self.old_urlopen

        def rewrite(request, timeout=0):
            request.full_url = request.full_url.replace("127.0.0.1:8000", f"127.0.0.1:{port}")
            return real_urlopen(request, timeout=timeout)

        helper.urllib.request.urlopen = rewrite
        self.addCleanup(self.restore_urlopen)

    def restore_paths(self):
        helper.DB_ENV_PATH = self.old_db_env
        helper.SERVER_ENV_PATH = self.old_server_env

    def restore_urlopen(self):
        helper.urllib.request.urlopen = self.old_urlopen

    def run_helper(self, *args):
        old_argv = sys.argv
        stdout = io.StringIO()
        try:
            sys.argv = ["sck-test-subject-expiry", *args]
            with contextlib.redirect_stdout(stdout):
                try:
                    helper.main()
                except SystemExit as error:
                    self.assertEqual(error.code, 0)
        finally:
            sys.argv = old_argv
        return json.loads(stdout.getvalue())

    def test_probe_and_renew_accept_zero_to_nine_fraction_digits(self):
        stamp = NOW_PLUS_30.split(".")[0]
        for n in range(10):
            digits = "123456789"[:n]
            with self.subTest(precision=n):
                timestamp = stamp + ("." + digits if n else "") + "Z"
                for args, status in [([EMAIL], "unique"), (["--renew", EMAIL], "renewed")]:
                    self.httpd.date = timestamp if status == "unique" else NOW_PLUS_30
                    self.httpd.renew_date = timestamp
                    out = self.run_helper(*args)
                    self.assertEqual(out["status"], status)
                    parsed = dt.datetime.fromisoformat(out["expires_at"].replace("Z", "+00:00"))
                    self.assertEqual(parsed.microsecond, int(digits[:6].ljust(6, "0")))

    def test_offset_and_invalid_dates(self):
        self.assertEqual(helper.validate_expiry("2027-01-25T01:02:03.123456789-07:00"),
                         "2027-01-25T01:02:03.123456-07:00")
        for value in ("2027-02-30T01:02:03Z", "2027-01-25T01:02:03.Z",
                      "2027-01-25T01:02:03.1234567890Z", "2027-01-25T01:02:03"):
            self.assertIsNone(helper.validate_expiry(value))

    def test_probe_outputs_unique_expiry(self):
        out = self.run_helper(EMAIL)
        self.assertEqual(out["status"], "unique")
        self.assertEqual(out["expires_at"], "2026-12-20T00:00:00.000Z")
        self.assertNotIn(EMAIL, json.dumps(out))

    def test_renew_protected_emits_subject_and_workspace_transaction(self):
        out = self.run_helper("--renew", EMAIL)
        self.assertEqual(out, {"status": "renewed", "expires_at": NOW_PLUS_30})
        renewal_sql = next(sql for sql in self.httpd.seen if sql.startswith("BEGIN TRANSACTION"))  # type: ignore[attr-defined]
        self.assertIn("UPDATE test_subject SET expires_at = time::now() + 30d", renewal_sql)
        self.assertIn("purge_in_progress != true", renewal_sql)
        self.assertIn("UPDATE workspace SET test_expires_at = time::now() + 30d", renewal_sql)
        self.assertIn(EMAIL, renewal_sql)

    def test_renew_unprotected_never_queries_database(self):
        Path(helper.SERVER_ENV_PATH).write_text("TEST_KIT_PROTECTED_EMAILS=other@example.com\n", encoding="utf-8")
        out = self.run_helper("--renew", EMAIL)
        self.assertEqual(out, {"status": "unknown", "reason": "not-protected"})
        self.assertEqual(self.httpd.seen, [])  # type: ignore[attr-defined]

    def test_renew_transaction_failure_is_not_reported_as_success(self):
        self.httpd.fail_renew = True  # type: ignore[attr-defined]
        out = self.run_helper("--renew", EMAIL)
        self.assertEqual(out, {"status": "unknown", "reason": "renew-blocked"})


if __name__ == "__main__":
    unittest.main()
