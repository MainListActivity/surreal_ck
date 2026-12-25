#!/usr/bin/env python3
import datetime as dt
import fcntl
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch

CLI = Path(__file__).with_name("meeting-evidence-backup.py")
SCOPE = "v1/ws/" + "a" * 64
OTHER = "v1/ws/" + "b" * 64
REMOTE = "fixture:bucket/meeting-evidence"


class TestBackup(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.vault, self.remote, self.custody, self.scratch, self.stage, bin_dir = [
            self.root / k for k in ["vault", "store", "custody", "scratch", "staging", "bin"]]
        for d in [self.vault, self.remote, self.custody, self.scratch, self.stage, bin_dir]:
            d.mkdir(mode=0o700)
        self.config = self.root / "rclone.conf"
        self.config.touch(mode=0o600)
        fake = bin_dir / "rclone"
        fake.write_text("""#!/usr/bin/env python3
from pathlib import Path
import os, shutil, sys
if sys.argv[1:] == ['version']:
    print('rclone v' + os.getenv('FAKE_VERSION', '1.53.3-DEV'))
    sys.exit(0)
assert sys.argv[1]=='--config'
assert len(sys.argv) == 5, 'legacy rclone rejected extra flags'
action, name = sys.argv[3:5]
failure = os.getenv('FAIL_' + action.upper())
if failure:
    print(failure + ' remote=fixture:private/key SIGNED=unsafe', file=sys.stderr)
    sys.exit(9)
path = Path(os.environ['FAKE_R2']) / name.split('/')[-1]
if action=='rcat':
    with path.open('xb') as out: shutil.copyfileobj(sys.stdin.buffer,out)
    if os.getenv('DURING'): Path(os.environ['DURING']).write_bytes(b'changed-after-put'*10)
elif action=='cat':
    if os.getenv('CORRUPT'): sys.stdout.buffer.write(b'corruption')
    else:
        with path.open('rb') as inp: shutil.copyfileobj(inp,sys.stdout.buffer)
else: raise AssertionError('no list/delete permission')
""")
        fake.chmod(0o700)
        self.env = dict(os.environ, FAKE_R2=str(self.remote), PATH=str(bin_dir) + os.pathsep + os.environ["PATH"])
        for scope in [SCOPE, OTHER]:
            for name, data in [("root.sha256", b"r" * 120), ("manifest.json", b"m" * 200), ("files/media.bin", b"x" * 4096)]:
                self.write(scope + "/" + name, data)
        self.write("v1/ws/" + "c" * 64 + "/files/unsealed.bin", b"u" * 100)
        self.write("v1/evidence-jobs/finalization/pending/" + "d" * 64, b"job" * 50)

    def write(self, key, data):
        target = self.vault / key
        target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        target.write_bytes(data)
        target.chmod(0o600)
        return target

    def call(self, args, ok=True, **env):
        p = subprocess.run(["python3", "-B", str(CLI), *map(str, args), "--scratch", str(self.scratch),
            "--remote", REMOTE, "--rclone-config", str(self.config)], env={**self.env, **env},
            stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        if ok == "incomplete":
            self.assertEqual(p.returncode, 3, p.stderr)
            return json.loads(p.stdout), p.stderr
        self.assertEqual(p.returncode == 0, ok, p.stderr)
        return json.loads(p.stdout) if ok else p.stderr

    def backup(self, **kwargs):
        return self.call(["backup", "--evidence-dir", self.vault, "--custody-dir", self.custody], **kwargs)

    def restore(self, receipt, current=None, **kwargs):
        return self.call(["restore", "--current-evidence-dir", current or self.vault,
            "--receipt", receipt, "--staging-parent", self.stage], **kwargs)

    def test_current_intent_dominates_old_unpurged_media_and_refuses_stale_authority(self):
        original = self.backup()
        self.assertEqual(original["unsealed_skipped"], 1)
        stale = self.root / "stale"
        shutil.copytree(self.vault, stale)
        marker = self.write(SCOPE + "/audit/delete-intent.json", b"i" * 180)
        new = self.backup()
        with tarfile.open(self.remote / new["object"]) as tar:
            self.assertEqual(tar.getmember(SCOPE + "/files/media.bin").size, 0)
            self.assertNotIn(SCOPE + "/root.sha256", tar.getnames())
            self.assertFalse(any("unsealed" in n or "evidence-jobs" in n for n in tar.getnames()))
        self.restore(original["receipt"], stale, ok=False)
        result = self.restore(original["receipt"])
        tree = Path(result["stage"]) / "quarantine"
        self.assertEqual((tree / SCOPE / "files/media.bin").stat().st_size, 0)
        self.assertEqual((tree / SCOPE / "audit/delete-intent.json").read_bytes(), marker.read_bytes())
        self.assertEqual((tree / OTHER / "files/media.bin").read_bytes(), b"x" * 4096)
        self.assertEqual((tree / OTHER / "root.sha256").read_bytes(), b"r" * 120)
        marker.unlink()
        self.backup(ok=False)
        self.assertEqual(len(list(self.remote.iterdir())), 2)

    def test_unrecognized_objects_do_not_stop_known_ones_and_are_never_reported_as_complete(self):
        first = self.backup()
        self.assertIs(first["complete"], True)
        secret = b"never copied " * 20
        for name in [SCOPE + "/audit/new-kind-v1.json", SCOPE + "/.hidden", SCOPE + "/future/item.json", "v1/ws/short", "v1/bad name"]:
            self.write(name, secret)
        self.write(OTHER + "/audit/linked", secret).unlink()
        (self.vault / OTHER / "audit/linked").symlink_to(self.config)
        result, error = self.backup(ok="incomplete")
        self.assertEqual((result["complete"], result["unrecognized"], result["sealed"]), (False, 6, 2))
        self.assertIn(b"incomplete: 6 unrecognized", error)
        self.assertNotIn(b"new-kind", error)
        record = json.loads(Path(result["receipt"]).read_text())
        self.assertIs(record["complete"], False)
        self.assertEqual(len(record["unrecognized_objects"]), 6)
        with tarfile.open(self.remote / result["object"]) as tar:
            self.assertEqual(tar.extractfile(OTHER + "/files/media.bin").read(), b"x" * 4096)
            self.assertFalse(any("new-kind" in n or "future" in n or "linked" in n for n in tar.getnames()))
        self.assertIs(self.restore(result["receipt"])["complete"], False)
        # A recognized name with an unsafe shape still aborts the whole run.
        (self.vault / SCOPE / "manifest.json").chmod(0o644)
        self.backup(ok=False)

    def test_correction_records_follow_their_package(self):
        records = [SCOPE + "/files/correction-v2.json", SCOPE + "/audit/correction-v3.json"]
        for key in records:
            self.write(key, b"correction" * 20)
        full = self.backup()
        self.assertEqual((full["complete"], full["unrecognized"]), (True, 0))
        tree = Path(self.restore(full["receipt"])["stage"]) / "quarantine"
        for key in records + [SCOPE + "/root.sha256", SCOPE + "/manifest.json"]:
            self.assertEqual((tree / key).read_bytes(), (self.vault / key).read_bytes())
        self.write(SCOPE + "/audit/delete-intent.json", b"i" * 180)
        for key in records:
            self.write(key, b"")
        self.assertIs(self.backup()["complete"], True)
        tree = Path(self.restore(full["receipt"])["stage"]) / "quarantine"
        for key in records:
            self.assertEqual((tree / key).stat().st_size, 0)
        stage = Path(self.call(["stage-loss", "--receipt", full["receipt"], "--staging-parent", self.stage])["stage"])
        with tarfile.open(stage / "BLOCKED-ciphertext.tar") as tar:
            for key in records:
                self.assertEqual(tar.getmember(key).size, 0)

    def test_total_disk_loss_yields_only_blocked_ciphertext_and_masks_previously_witnessed_deletes(self):
        old = self.backup()
        self.write(SCOPE + "/audit/delete-intent.json", b"d" * 140)
        self.backup()
        shutil.rmtree(self.vault)
        self.restore(old["receipt"], ok=False)
        result = self.call(["stage-loss", "--receipt", old["receipt"], "--staging-parent", self.stage])
        self.assertTrue(result["blocked"])
        stage = Path(result["stage"])
        self.assertEqual({p.name for p in stage.iterdir()}, {"BLOCKED-NO-CURRENT-DELETION-AUTHORITY", "BLOCKED-ciphertext.tar"})
        with tarfile.open(stage / "BLOCKED-ciphertext.tar") as tar:
            self.assertFalse(any(p.endswith("/root.sha256") for p in tar.getnames()))
            self.assertEqual(tar.getmember(SCOPE + "/files/media.bin").size, 0)
            self.assertEqual(tar.extractfile(OTHER + "/files/media.bin").read(), b"x" * 4096)

    def test_readback_and_mutation_leave_no_receipt(self):
        self.backup(ok=False, CORRUPT="1")
        self.backup(ok=False, DURING=str(self.vault / SCOPE / "files/media.bin"))
        self.assertFalse(list(self.custody.glob("*.receipt.json")))

    def test_legacy_version_and_full_readback_contract(self):
        error = self.backup(ok=False, FAKE_VERSION="1.53.2")
        self.assertIn(b"rclone 1.53.2 unsupported; need >= 1.53.3", error)
        self.assertFalse(list(self.remote.iterdir()))
        self.assertFalse(list(self.custody.iterdir()))
        result = self.backup()
        record = json.loads(Path(result["receipt"]).read_text())
        self.assertEqual(result["sha256"], result["readback_sha256"])
        self.assertEqual(result["readback_sha256"], record["sha256"])
        self.assertEqual(result["bytes"], result["readback_bytes"])
        self.assertEqual(result["readback_bytes"], record["bytes"])
        self.assertEqual(self.restore(result["receipt"])["sha256"], record["sha256"])

    def test_transfer_failures_report_only_exit_and_allowlisted_category(self):
        cases = [
            ("FAIL_RCAT", "Fatal error: unknown flag: --size", "upload", "unknown flag"),
            ("FAIL_RCAT", "AccessDenied: example", "upload", "auth"),
            ("FAIL_CAT", "dial tcp: i/o timeout", "readback", "network"),
            ("FAIL_CAT", "NoSuchKey", "readback", "not found"),
            ("FAIL_RCAT", "InvalidPart", "upload", "s3 protocol"),
            ("FAIL_RCAT", "unrecognized raw upstream payload", "upload", "other"),
        ]
        for env_key, err, phase, label in cases:
            with self.subTest(label=label):
                error = self.backup(ok=False, **{env_key: err})
                self.assertEqual(error.decode(), "meeting evidence backup/restore failed: "
                                 f"R2 {phase} failed: rclone exit=9 category={label}\n")
        self.assertFalse(list(self.custody.glob("*.receipt.json")))
        original = self.backup()
        for mode in ["restore", "stage-loss"]:
            base = [mode, "--receipt", original["receipt"], "--staging-parent", self.stage]
            if mode == "restore":
                base += ["--current-evidence-dir", self.vault]
            error = self.call(base, ok=False, FAIL_CAT="AccessDenied")
            self.assertEqual(error, b"meeting evidence backup/restore failed: "
                                    b"R2 restore download failed: rclone exit=9 category=auth\n")
        self.assertFalse(list(self.stage.iterdir()))

    def test_copy_race_aborts_before_upload_and_parallel_writer_cannot_acquire_destination(self):
        spec = importlib.util.spec_from_file_location("d50_local_fixture", CLI)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        original = module.make_snapshot

        def changing(*args):
            result = original(*args)
            self.write(SCOPE + "/audit/delete-intent.json", b"pending" * 20)
            return result

        with patch.object(module, "make_snapshot", side_effect=changing), patch.object(module, "transfer") as transport:
            with self.assertRaisesRegex(ValueError, "no upload"):
                module.backup(SimpleNamespace(remote=REMOTE), self.scratch, self.vault, self.custody, ["fixture"])
            transport.assert_not_called()
        fd = os.open(self.custody, os.O_RDONLY | os.O_DIRECTORY)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.backup(ok=False)
            self.assertFalse(list(self.remote.iterdir()))
        finally:
            os.close(fd)

    def test_links_overlap_and_corrupt_download(self):
        original = self.backup()
        source = self.vault / OTHER / "files/media.bin"
        source.unlink()
        source.symlink_to(self.vault / SCOPE / "files/media.bin")
        self.backup(ok=False)
        self.restore(original["receipt"], ok=False)
        source.unlink()
        self.write(OTHER + "/files/media.bin", b"x" * 4096)
        self.restore(original["receipt"], ok=False, CORRUPT="1")
        self.call(["restore", "--current-evidence-dir", self.vault, "--receipt", original["receipt"],
            "--staging-parent", self.vault], ok=False)
        self.assertFalse(list(self.stage.iterdir()))

    def test_expiry_future_and_tar_traversal(self):
        original = self.backup()
        receipt = Path(original["receipt"])
        record = json.loads(receipt.read_bytes())
        for delta in [-35, 2]:
            stamp = (dt.datetime.now(dt.timezone.utc) + dt.timedelta(days=delta)).strftime("%Y%m%dT%H%M%SZ")
            altered = {**record, "object": "meeting-evidence-" + stamp + "-" + "a" * 32 + ".tar"}
            receipt.write_text(json.dumps(altered))
            self.assertIn(b"35-day", self.restore(receipt, ok=False))
        tarpath = self.remote / record["object"]
        with tarfile.open(tarpath, "w") as tar:
            entry = tarfile.TarInfo(SCOPE + "/files/../../../../unowned")
            entry.size = 100
            tar.addfile(entry, io.BytesIO(b"x" * 100))
        record.update(bytes=tarpath.stat().st_size, sha256=hashlib.sha256(tarpath.read_bytes()).hexdigest())
        receipt.write_text(json.dumps(record))
        self.restore(receipt, ok=False)
        self.assertFalse(list(self.stage.iterdir()))
        self.assertFalse((self.root / "unowned").exists())


if __name__ == "__main__":
    unittest.main()
