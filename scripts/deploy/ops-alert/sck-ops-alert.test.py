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
    def __init__(self, status):
        self.status = status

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


class OpsAlertTests(unittest.TestCase):
    def run_main(self, env_text, opener, *extra):
        with tempfile.TemporaryDirectory() as directory:
            env_file = Path(directory) / "server.env"
            env_file.write_text(env_text)
            with patch("sys.stderr", new_callable=io.StringIO) as stderr:
                code = alert.main(["--env-file", str(env_file), "--unit", UNIT, *extra], now=NOW, opener=opener,
                                  state_reader=lambda unit: {"Result": "exit-code", "ExecMainStatus": "1"},
                                  hostname=lambda: "fixture-host")
            return code, stderr.getvalue()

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


if __name__ == "__main__":
    unittest.main()
