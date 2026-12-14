import datetime as dt
import hashlib
import importlib.util
import json
import os
from pathlib import Path
from types import SimpleNamespace
import tempfile
import unittest
from unittest.mock import patch

import host

spec = importlib.util.spec_from_file_location("monitor", Path(__file__).absolute().parents[1]/"backup-monitor.py")
monitor = importlib.util.module_from_spec(spec)
spec.loader.exec_module(monitor)


class Wiring(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name)
        self.env = dict(CACHE_DIRECTORY=tmp.name, STATE_DIRECTORY=tmp.name, CREDENTIALS_DIRECTORY=tmp.name,
                        CF_ACCOUNT_ID="a"*32, D1_UUID="uuid", OFFSITE_AGE_RECIPIENT="age",
                        IDP_D1_REMOTE="writer:bucket/idp-d1")
        self.data = b"test ciphertext"
        self.remote = self.data

    def fake(self, argv, timeout, stdout):
        if "--output" in argv:
            Path(argv[-1]).write_bytes(self.data)
            return SimpleNamespace(stdout=json.dumps(dict(stage="encrypted_local_only", bytes=len(self.data),
                        sha256=hashlib.sha256(self.data).hexdigest(), rows_read=4, queries=3)))
        if "copyto" in argv:
            self.assertIn("--immutable", argv)
            self.assertEqual(Path(argv[-3]).read_bytes(), self.data)
        else:
            self.assertIn("cat", argv)
            stdout.write(self.remote)

    def test_remote_corruption(self):
        for data in (b"", self.data+b"!", b"x"*len(self.data)):
            self.remote = data
            with patch.object(host, "execute", self.fake), self.assertRaises(ValueError):
                host.run(self.env)
            self.assertFalse(list(self.path.glob("*.json")))

    def test_verified_receipt(self):
        with patch.object(host, "execute", self.fake):
            host.run(self.env)
        path, = self.path.glob("*.receipt.json")
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        rec = json.loads(path.read_text())
        with self.assertRaises(FileExistsError):
            host.publish(self.path, rec)
        source = hashlib.sha256(("a"*32+":uuid").encode()).hexdigest()
        now = dt.datetime.now(monitor.UTC)
        args = SimpleNamespace(mode="integrity", scratch=self.path, rclone_config=None)
        with patch.dict(os.environ, IDP_D1_SOURCE_SHA256=source), patch.object(
                monitor, "remote_size", return_value=len(self.data)), patch.object(monitor, "check_digest") as digest:
            def check(t=now):
                monitor.check(args, "idp-d1", self.path, "read:bucket/idp-d1", t)
            check()
            digest.assert_called_once()
            with self.assertRaisesRegex(monitor.Failed, "receipt_stale"):
                check(now+dt.timedelta(hours=27))
            os.environ["IDP_D1_SOURCE_SHA256"] = "0"*64
            with self.assertRaisesRegex(monitor.Failed, "receipt_invalid"):
                check()

    def test_partial_registration(self):
        for name in ("IDP_D1_MONITOR_REMOTE", "IDP_D1_SOURCE_SHA256"):
            with patch.dict(os.environ, {name:""}, clear=True), patch.object(monitor, "private_file",return_value=True), \
                    patch.object(monitor, "check_version"), patch.object(monitor, "alert",return_value=True) as alert:
                monitor.main(["freshness", "--db-receipts","a","--meeting-receipts","b",
                              "--db-remote","db:b/surrealdb","--meeting-remote","r:b/meeting-evidence",
                              "--rclone-config","x","--alert-env","y","--scratch","z"])
                self.assertEqual(alert.call_args.args[1:], ("idp-d1","config_invalid"))
