import importlib.util
import io
import json
import os
from pathlib import Path
import stat
import subprocess
import tarfile
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("delivery_state_backup", HERE / "delivery-state-backup.py")
backup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(backup)

ORDER = "txn_" + "a" * 26
LICENSE = "licenses/lic_" + "b" * 64 + "/2027-12-05.json"
UPGRADE = "upgrades/00000000-0000-4000-8000-000000000001/orders/" + ORDER
REMOTE = "fixture:bucket/delivery-state/sandbox"
FAULT = "fixture-rclone-key-must-not-leak"


class BackupTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        keys = tempfile.TemporaryDirectory()
        cls.addClassCleanup(keys.cleanup)
        cls.key = Path(keys.name) / "recipient.key"
        cls.certificate = Path(keys.name) / "recipient.pem"
        subprocess.run(
            ["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=Delivery backup fixture",
             "-days", "1", "-keyout", str(cls.key), "-out", str(cls.certificate)],
            check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        cls.key.chmod(0o600)

    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.addCleanup(os.umask, os.umask(0o077))
        self.root = Path(root.name)
        self.state = self.root / "state"
        self.scratch = self.root / "scratch"
        self.bucket = self.root / "bucket"
        binaries = self.root / "bin"
        for directory in (self.state, self.scratch, self.bucket, binaries):
            directory.mkdir(mode=0o700)
        self.config = self.root / "rclone.conf"
        self.config.write_text(FAULT)
        self.expected = {
            backup.KEY: b"fixture signing-key bytes",
            LICENSE: b"fixture signed license",
            f"orders/{ORDER}/provisioned.json": b'{"resources":[]}',
            f"orders/{ORDER}/revoke-attempted": b"1",
            f"orders/{ORDER}/tofu.key": b"fixture tofu state key",
            f"orders/{ORDER}/tofu/terraform.tfstate": b"fixture encrypted Terraform state",
            f"{ORDER}/ma-hono-identity.json": b"fixture persistent IdP handoff",
            f"{ORDER}/ma-hono-client.done": b"",
            f"{UPGRADE}/switch-requested": b"",
            f"{UPGRADE}/upgrade-report.json": b"fixture upgrade report",
        }
        for name, data in self.expected.items():
            self.write_state(name, data)
        for name in [
            "credentials/unused/identity.age-key", "tmp/clear.tar.gz", ".bun/install/cache",
            f"orders/{ORDER}/ssh.key", f"orders/{ORDER}/ssh-key.enc", f"orders/{ORDER}/activation-link",
            f"orders/{ORDER}/tofu/delivery.plan", f"orders/{ORDER}/tofu/.terraform/provider",
            f"{UPGRADE}/ssh-key.enc", f"inputs/{ORDER}/rclone.conf", f"{LICENSE}.temporary",
            f"orders/{ORDER}/credentials/leak.txt", "future-state/unknown",
        ]:
            self.write_state(name, b"excluded fixture")
        (self.state / "credentials").chmod(0)
        self.addCleanup((self.state / "credentials").chmod, 0o700)
        rclone = binaries / "rclone"
        rclone.write_text("""#!/usr/bin/env python3
from pathlib import Path
import os, shutil, sys
assert sys.argv[1] == "--config"
mode, *args = sys.argv[3:]
bucket = Path(os.environ["DELIVERY_TEST_BUCKET"])
remote = "fixture:bucket/delivery-state/sandbox/"
object_path = lambda value: bucket / value.removeprefix(remote)
if mode == "cat":
    sys.stdout.buffer.write(object_path(args[0]).read_bytes())
    if os.environ.get("DELIVERY_TEST_FAIL") == "digest":
        sys.stdout.buffer.write(b"corrupt data")
    if os.environ.get("DELIVERY_TEST_FAIL") == "readback":
        sys.exit(1)
elif mode == "copyto" and args[0].startswith(remote):
    assert len(args) == 2
    shutil.copyfile(object_path(args[0]), args[1])
elif mode == "copyto" and args[1].startswith(remote):
    assert args[2:] == ["--immutable"]
    if os.environ.get("DELIVERY_TEST_FAIL") == "upload":
        print(Path(sys.argv[2]).read_text(), file=sys.stderr)
        sys.exit(1)
    path = object_path(args[1])
    assert not path.exists()
    shutil.copyfile(args[0], path)
else:
    sys.exit(1)
""")
        rclone.chmod(0o700)
        environment = patch.dict(os.environ, {"PATH": str(binaries) + os.pathsep + os.environ["PATH"],
                                               "DELIVERY_TEST_BUCKET": str(self.bucket)})
        environment.start()
        self.addCleanup(environment.stop)

    def write_state(self, name, data):
        path = self.state / name
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        path.write_bytes(data)
        return path

    def run_main(self, mode, *arguments, remote=REMOTE):
        args = [mode, "--certificate", str(self.certificate), "--scratch", str(self.scratch),
                "--rclone-config", str(self.config), "--remote", remote, *arguments]
        with redirect_stderr(io.StringIO()) as errors, redirect_stdout(io.StringIO()) as output:
            result = backup.main(args)
        return result, output.getvalue(), errors.getvalue()

    def take_backup(self):
        result, output, errors = self.run_main("backup", "--state-dir", str(self.state))
        self.assertEqual((result, errors), (0, ""))
        receipt = json.loads(output)
        self.assertRegex(receipt["object"], backup.OBJECT)
        self.assertEqual(receipt["files"], len(self.expected))
        self.assertEqual(receipt["licenses"], 1)
        return receipt

    def restore(self, receipt):
        return self.run_main("restore", "--key", str(self.key), "--object", receipt["object"], "--sha256", receipt["sha256"])

    def test_gcm_round_trip_archives_only_allowlisted_state_with_private_ownership(self):
        receipt = self.take_backup()
        ciphertext = self.bucket / receipt["object"]
        self.assertEqual(receipt["sha256"], backup.file_digest(ciphertext))
        self.assertNotIn(self.expected[backup.KEY], ciphertext.read_bytes())
        self.assertEqual(list(self.scratch.iterdir()), [])
        result, output, errors = self.restore(receipt)
        self.assertEqual((result, errors), (0, ""))
        self.assertEqual(json.loads(output)["files"], len(self.expected))
        restored = self.scratch / "restored"
        self.assertEqual({path.relative_to(restored).as_posix(): path.read_bytes()
                          for path in restored.rglob("*") if path.is_file()}, self.expected)
        for path in [restored, *restored.rglob("*")]:
            self.assertEqual(path.stat().st_uid, os.geteuid())
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o700 if path.is_dir() else 0o600)
        self.assertEqual(self.restore(receipt)[0], 1)
        self.assertEqual(set(self.scratch.iterdir()), {restored})

    def test_root_insecure_directory_wrong_owner_or_public_file_block_upload(self):
        arguments = ("backup", "--state-dir", str(self.state))
        with patch.object(backup.os, "geteuid", return_value=0):
            self.assertIn("非 root", self.run_main(*arguments)[2])
        with patch.object(backup.os, "geteuid", return_value=os.geteuid() + 1):
            with self.assertRaisesRegex(backup.BackupError, "目录须由执行用户持有"):
                backup.archive_state(self.state, self.scratch / "unauthorized.cms", self.certificate)
        for path, mode, expected in ((self.state, 0o755, 0o700), (self.state / backup.KEY, 0o640, 0o600),
                                     (self.state / "licenses", 0o750, 0o700), (self.config, 0o644, 0o600)):
            with self.subTest(path=path):
                path.chmod(mode)
                self.assertEqual(self.run_main(*arguments)[:2], (1, ""))
                path.chmod(expected)
        self.assertEqual(list(self.bucket.iterdir()), [])

    def test_symlink_hardlink_and_fifo_in_included_paths_block_upload(self):
        selected = self.state / backup.KEY
        selected.unlink()
        other = self.state / "tmp" / "clear.tar.gz"
        for link in (lambda: selected.symlink_to(other), lambda: os.link(other, selected), lambda: os.mkfifo(selected, 0o600)):
            link()
            self.assertEqual(self.run_main("backup", "--state-dir", str(self.state))[:2], (1, ""))
            selected.unlink()
        self.write_state(backup.KEY, b"fixture")
        (self.state / "licenses").rename(self.state / "outside")
        (self.state / "licenses").symlink_to(self.state / "outside", target_is_directory=True)
        self.assertEqual(self.run_main("backup", "--state-dir", str(self.state))[:2], (1, ""))
        self.assertEqual(list(self.bucket.iterdir()), [])

    def test_absent_key_remote_overlap_and_concurrent_change_block_upload(self):
        args = ("backup", "--state-dir", str(self.state))
        self.assertEqual(self.run_main(*args, remote="fixture:bucket/surrealdb")[:2], (1, ""))
        (self.state / backup.KEY).unlink()
        self.assertIn("签发私钥文件缺失", self.run_main(*args)[2])
        self.write_state(backup.KEY, b"fixture")
        collect_original = backup.collect

        def change_before_readback(fd, parts, files, archive=None):
            if not parts and archive is None:
                self.write_state(f"orders/{ORDER}/provisioned.json", b"changed")
            return collect_original(fd, parts, files, archive)

        with patch.object(backup, "collect", side_effect=change_before_readback):
            self.assertIn("归档期间交付状态变化", self.run_main(*args)[2])
        self.assertEqual(list(self.bucket.iterdir()), [])

    def test_transport_failure_exits_nonzero_without_receipt_or_credential(self):
        for fault in ("upload", "readback", "digest"):
            with self.subTest(fault=fault), patch.dict(os.environ, {"DELIVERY_TEST_FAIL": fault}):
                result, output, errors = self.run_main("backup", "--state-dir", str(self.state))
                self.assertEqual((result, output), (1, ""))
                self.assertIn("异地", errors)
                self.assertNotIn(FAULT, errors)
                self.assertEqual(list(self.scratch.iterdir()), [])

    def test_restore_validates_received_sha_and_gcm_before_creating_destination(self):
        receipt = self.take_backup()
        ciphertext = self.bucket / receipt["object"]
        raw = bytearray(ciphertext.read_bytes())
        raw[len(raw) // 2] ^= 1
        ciphertext.write_bytes(raw)
        self.assertIn("SHA-256 不匹配", self.restore(receipt)[2])
        self.assertIn("归档解密或认证失败", self.restore({**receipt, "sha256": backup.file_digest(ciphertext)})[2])
        self.assertEqual(list(self.scratch.iterdir()), [])

    def test_restore_rejects_unknown_traversal_duplicate_and_link_members(self):
        for name, member_type in [("credentials/x", tarfile.REGTYPE), ("../escape", tarfile.REGTYPE),
                                  (backup.KEY, tarfile.REGTYPE), (LICENSE, tarfile.SYMTYPE), (LICENSE, tarfile.LNKTYPE)]:
            with self.subTest(name=name, type=member_type), tempfile.TemporaryDirectory(dir=self.scratch) as directory:
                plaintext = Path(directory) / "archive.tar.gz"
                with tarfile.open(plaintext, "w:gz") as archive:
                    archive.addfile(tarfile.TarInfo(backup.KEY))
                    entry = tarfile.TarInfo(name)
                    entry.type, entry.linkname = member_type, "outside"
                    archive.addfile(entry)
                with self.assertRaisesRegex(backup.BackupError, "归档包含"):
                    backup.extract_state(plaintext, Path(directory) / "stage")
        self.assertFalse((self.scratch / "escape").exists())


if __name__ == "__main__":
    unittest.main()
