import contextlib
import datetime as dt
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

PATH = Path(__file__).with_name("backup-monitor.py")
spec = importlib.util.spec_from_file_location("backup_monitor", PATH)
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
NOW = dt.datetime(2026, 12, 9, 10, 0, tzinfo=m.UTC)
PAYLOAD = b"ciphertext" * 120000
DIGEST = hashlib.sha256(PAYLOAD).hexdigest()
SOURCE = "1" * 64


class Tests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.addCleanup(os.umask, os.umask(0o077))
        self.root = Path(temp.name).resolve()
        self.paths = {name: self.root / name for name in ("db", "meeting", "idp-d1", "scratch", "config", "alert")}
        for name, path in self.paths.items():
            if name in ("config", "alert"):
                path.touch(mode=0o600)
            else:
                path.mkdir(mode=0o700)
        self.objects = {kind: self.receipt(kind, NOW - dt.timedelta(hours=2)) for kind in ("surrealdb", "meeting")}

    def receipt(self, kind, when):
        if kind == "surrealdb":
            obj = when.strftime("surrealdb-%Y%m%dT%H%M%S%fZ.cms")
        elif kind == "idp-d1":
            obj = when.strftime("idp-d1-%Y%m%dT%H%M%SZ.sql.age")
        else:
            obj = when.strftime("meeting-evidence-%Y%m%dT%H%M%SZ-") + "a" * 32 + ".tar"
        path = self.paths["db" if kind == "surrealdb" else kind] / (obj + ".receipt.json")
        record = dict(version=1, remote=f"writer:bucket/{m.PREFIXES[kind]}",
                      object=obj, bytes=len(PAYLOAD), sha256=DIGEST)
        if kind == "idp-d1":
            record.update(stage="verified_remote", source_sha256=SOURCE)
        path.write_text(json.dumps(record))
        if kind == "surrealdb":
            path.chmod(0o640)
        return obj

    def run_monitor(self, mode, read, alerted=True):
        out = io.StringIO()
        with patch.object(m, "rclone", side_effect=read) as rclone, patch.object(
                m, "alert", return_value=alerted) as alert, contextlib.redirect_stdout(out):
            rc = self.invoke(mode)
        return rc, [c.args[1:] for c in alert.call_args_list], out.getvalue(), rclone

    def invoke(self, mode):
        return m.main([mode, "--db-receipts", str(self.paths["db"]),
                       "--meeting-receipts", str(self.paths["meeting"]),
                       "--rclone-config", str(self.paths["config"]), "--alert-env", str(self.paths["alert"]),
                       "--scratch", str(self.paths["scratch"]), "--db-remote", "reader:bucket/surrealdb",
                       "--meeting-remote", "reader:bucket/meeting-evidence"], now=NOW)

    def listing(self, _conf, cmd, *args, **kw):
        if cmd == "version":
            return b"rclone v1.53.3-DEV\n"
        self.assertEqual(cmd, "lsjson")
        self.assertEqual(args[1:5], ("--files-only", "--no-modtime", "--no-mimetype", "--include"))
        return json.dumps([dict(Path=args[-1][1:], Size=len(PAYLOAD), IsDir=False)]).encode()

    def test_fresh_no_content_download(self):
        with patch.object(m, "check_digest", side_effect=AssertionError):
            rc, calls, output, _ = self.run_monitor("freshness", self.listing)
        self.assertEqual((rc, calls), (0, []))
        self.assertEqual(output.count("status=ok"), 2)

    def test_partial_meeting_backup_is_not_reported_as_healthy(self):
        path = self.paths["meeting"] / (self.objects["meeting"] + ".receipt.json")
        for complete, expected in [(True, (0, [])), (False, (10, [("meeting", "backup_failed")]))]:
            path.write_text(json.dumps({**json.loads(path.read_text()), "complete": complete}))
            rc, calls, _, _ = self.run_monitor("freshness", self.listing)
            self.assertEqual((rc, calls), expected)

    def test_injected_stale_missing_size_mismatch_alerts(self):
        for fault, category in [("stale", "receipt_stale"), ("missing", "object_missing"),
                                ("wrong_size", "size_mismatch")]:
            with self.subTest(fault=fault):
                old = self.paths["db"] / (self.objects["surrealdb"] + ".receipt.json")
                if fault == "stale":
                    old.unlink()
                    oldest = self.receipt("surrealdb", NOW - dt.timedelta(hours=26, seconds=1))

                def remote(conf, cmd, *args, **kw):
                    if cmd != "version" and args[0].endswith("/surrealdb"):
                        self.assertNotEqual(fault, "stale", "old receipt should not access R2")
                        if fault == "missing":
                            return b'[]'
                        return json.dumps([dict(Path=args[-1][1:], Size=len(PAYLOAD) - 1, IsDir=False)]).encode()
                    return self.listing(conf, cmd, *args, **kw)

                rc, alerts, output, _ = self.run_monitor("freshness", remote)
                self.assertEqual((rc, alerts), (10, [("surrealdb", category)]))
                self.assertIn(f"category={category} alert=ok", output)
                self.assertIn("kind=meeting check=freshness status=ok", output)
                if fault == "stale":
                    (self.paths["db"] / (oldest + ".receipt.json")).unlink()
                    self.receipt("surrealdb", NOW - dt.timedelta(hours=2))

    def test_corrupt_newest_does_not_fall_back_and_undelivered_fails_unit(self):
        newer = self.receipt("meeting", NOW - dt.timedelta(hours=1))
        (self.paths["meeting"] / (newer + ".receipt.json")).write_text("invalid secret-like content")
        rc, calls, out, _ = self.run_monitor("freshness", self.listing, alerted=False)
        self.assertEqual(rc, 1)
        self.assertEqual(calls, [("meeting", "receipt_invalid")])
        self.assertNotIn("secret", out)

    def test_freshness_boundary_and_future(self):
        (self.paths["db"] / (self.objects["surrealdb"] + ".receipt.json")).unlink()
        self.receipt("surrealdb", NOW - dt.timedelta(hours=26))
        self.assertEqual(self.run_monitor("freshness", self.listing)[0], 0)
        self.receipt("surrealdb", NOW + dt.timedelta(seconds=1))
        self.assertEqual(self.run_monitor("freshness", self.listing)[1], [("surrealdb", "receipt_invalid")])

    def test_alert_subprocess_uses_only_company_fixed_fields(self):
        with patch.object(m.subprocess, "run") as run:
            run.return_value.returncode = 0
            self.assertTrue(m.alert(self.paths["alert"], "meeting", "object_missing"))
        self.assertEqual(run.call_args.args[0],
                         [m.ALERT, "--env-file", str(self.paths["alert"]), "--company-only",
                          "--backup-check", "meeting", "object_missing"])
        self.assertIs(run.call_args.kwargs["stderr"], m.subprocess.DEVNULL)

    def test_integrity_detects_damage_and_cleans_scratch(self):
        for payload, categories in [(PAYLOAD, []), (b"x" + PAYLOAD[1:], ["digest_mismatch"]),
                                    (PAYLOAD[:-1], ["size_mismatch"]), (PAYLOAD + b"x", ["size_mismatch"])]:
            with self.subTest(payload_bytes=len(payload)), patch.object(m.subprocess, "Popen") as popen:
                for_mock = popen.return_value.__enter__.return_value
                popen.return_value.__enter__.side_effect = lambda: setup_stream(for_mock, payload)
                rc, errors, _, _ = self.run_monitor("integrity", self.listing)
                self.assertEqual(errors, [(kind, err) for kind in ("surrealdb", "meeting") for err in categories])
                self.assertEqual(rc, 10 if categories else 0)
                self.assertFalse(list(self.paths["scratch"].iterdir()))

    def test_idp_d1_not_enabled_is_neither_success_nor_alert(self):
        empty = {"IDP_D1_MONITOR_REMOTE": "", "IDP_D1_SOURCE_SHA256": ""}
        for env in ({}, empty):
            with patch.dict(os.environ, env):
                rc, alerts, out, _ = self.run_monitor("freshness", self.listing)
            self.assertEqual((rc, alerts), (0, []))
            self.assertIn("kind=idp-d1 check=freshness status=not_enabled", out)
            self.assertNotIn("kind=idp-d1 check=freshness status=ok", out)
            self.assertEqual(out.count("status=ok"), 2)
        for name, value in (("IDP_D1_MONITOR_REMOTE", "reader:bucket/idp-d1"), ("IDP_D1_SOURCE_SHA256", SOURCE)):
            with patch.dict(os.environ, {**empty, name: value}):
                rc, alerts, out, _ = self.run_monitor("freshness", self.listing)
            self.assertEqual((rc, alerts), (10, [("idp-d1", "config_invalid")]))
            self.assertNotIn("not_enabled", out)

    def test_every_reported_category_is_accepted_by_the_alert_helper(self):
        helper = PATH.parent / "ops-alert" / "sck-ops-alert.py"
        helper_spec = importlib.util.spec_from_file_location("ops_alert", helper)
        ops = importlib.util.module_from_spec(helper_spec)
        helper_spec.loader.exec_module(ops)
        self.assertIn("backup_failed", ops.BACKUP_CATEGORIES)
        self.assertLessEqual(set(m.OBJECTS), set(ops.BACKUP_KINDS))

    def test_idp_d1_requires_fresh_receipt_from_configured_source(self):
        with patch.object(m, "IDP_DIR", self.paths["idp-d1"]), patch.dict(
            os.environ, {"IDP_D1_MONITOR_REMOTE": "reader:bucket/idp-d1",
                         "IDP_D1_SOURCE_SHA256": SOURCE},
        ):
            self.assertEqual(self.run_monitor("freshness", self.listing)[1],
                             [("idp-d1", "receipt_missing")])
            old = self.receipt("idp-d1", NOW - dt.timedelta(hours=27))
            self.assertEqual(self.run_monitor("freshness", self.listing)[1],
                             [("idp-d1", "receipt_stale")])
            (self.paths["idp-d1"] / (old + ".receipt.json")).unlink()
            self.receipt("idp-d1", NOW - dt.timedelta(hours=1))
            self.assertIn("kind=idp-d1 check=freshness status=ok",
                          self.run_monitor("freshness", self.listing)[2])
            with patch.dict(os.environ, {"IDP_D1_SOURCE_SHA256": "2" * 64}):
                self.assertEqual(self.run_monitor("freshness", self.listing)[1],
                                 [("idp-d1", "receipt_invalid")])

    @unittest.skipUnless(os.environ.get("BACKUP_MONITOR_TEST_LEGACY") == "1", "exact binary in compatibility CI")
    def test_pinned_rclone_reads_real_fixture_and_rejects_missing(self):
        self.objects["idp-d1"] = self.receipt("idp-d1", NOW - dt.timedelta(hours=2))
        for kind, prefix in m.PREFIXES.items():
            folder = self.root / "backend" / "bucket" / prefix
            folder.mkdir(parents=True)
            (folder / self.objects[kind]).write_bytes(PAYLOAD)
            (folder / "decoy").write_bytes(b"ignored")
        self.paths["config"].write_text(f"[reader]\ntype=alias\nremote={self.root / 'backend'}\n")
        self.assertTrue(m.rclone(self.paths["config"], "version").startswith(b"rclone v1.53.3"))
        with patch.object(m, "alert", return_value=True) as alerts, patch.object(
                m, "IDP_DIR", self.paths["idp-d1"]), patch.dict(
                os.environ, {"IDP_D1_MONITOR_REMOTE": "reader:bucket/idp-d1",
                             "IDP_D1_SOURCE_SHA256": SOURCE}):
            self.assertEqual(self.invoke("freshness"), 0)
            self.assertEqual(self.invoke("integrity"), 0)
            self.assertFalse(alerts.called)
            (self.root / "backend" / "bucket" / "meeting-evidence" / self.objects["meeting"]).unlink()
            self.assertEqual(self.invoke("freshness"), 10)
            self.assertEqual(alerts.call_args.args[1:], ("meeting", "object_missing"))
        self.assertFalse(list(self.paths["scratch"].iterdir()))


def setup_stream(process, payload):
    process.stdout = io.BytesIO(payload)
    process.wait.return_value = 0
    process.poll.return_value = 0
    return process


if __name__ == "__main__":
    unittest.main()
