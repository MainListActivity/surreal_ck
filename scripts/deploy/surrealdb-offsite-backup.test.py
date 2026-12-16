from contextlib import redirect_stdout
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import time
import tarfile
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch


SCRIPT = Path(__file__).with_name("surrealdb-offsite-backup.py")
spec = importlib.util.spec_from_file_location("offsite_backup", SCRIPT)
backup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(backup)


class ViewerRegistrationTests(unittest.TestCase):
    def test_absent_registration_keeps_strict_policy_and_symlink_is_not_followed(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(backup, "__file__", str(Path(directory) / "backup.py")):
            self.assertFalse(backup.registered_viewer())
            (Path(directory) / "backup-ns-viewer.allow").symlink_to(SCRIPT)
            with self.assertRaises(OSError):
                backup.registered_viewer()

    def test_registration_is_one_exact_root_controlled_entry(self):
        parent = SimpleNamespace(st_mode=stat.S_IFDIR | 0o755, st_uid=0)
        file = SimpleNamespace(st_mode=stat.S_IFREG | 0o644, st_uid=0, st_gid=0, st_nlink=1)
        expected = b"main:sck_claims_viewer:VIEWER\n"
        with (patch.object(Path, "resolve", return_value=SCRIPT.absolute()),
              patch.object(Path, "lstat", return_value=parent),
              patch.object(os, "open", return_value=91), patch.object(os, "close"),
              patch.object(os, "fstat", return_value=file),
              patch.object(os, "read", return_value=expected) as read):
            self.assertTrue(backup.registered_viewer())
            for bad in (b"", expected * 2, expected.replace(b"main", b"other"),
                        expected.replace(b"VIEWER", b"OWNER"), b"*"):
                read.return_value = bad
                with self.assertRaises(RuntimeError):
                    backup.registered_viewer()
            read.return_value = expected
            for obj, field, value in ((file, "st_uid", 1000), (file, "st_gid", 1000),
                                      (file, "st_mode", stat.S_IFREG | 0o664), (file, "st_nlink", 2),
                                      (parent, "st_uid", 1000), (parent, "st_mode", stat.S_IFDIR | 0o777)):
                with patch.object(obj, field, value), self.assertRaises(RuntimeError):
                    backup.registered_viewer()


class RemoteDigestTests(unittest.TestCase):
    def test_hashes_multi_chunk_remote_output(self):
        chunk_size = backup.upgrade.TRANSFER_CHUNK
        payload = b"a" * chunk_size + b"second chunk"
        with io.BytesIO(payload) as stream, patch.object(backup.subprocess, "Popen") as popen:
            process = popen.return_value.__enter__.return_value
            process.stdout = stream
            process.wait.return_value = 0

            with patch.object(stream, "read", wraps=stream.read) as read:
                self.assertEqual(
                    backup.remote_digest(["rclone", "--config", "fixture.conf"], "backup:db/archive.cms"),
                    hashlib.sha256(payload).hexdigest(),
                )
            self.assertGreaterEqual(read.call_count, 3)
            self.assertTrue(all(0 < call.args[0] <= chunk_size for call in read.call_args_list))

    def test_rejects_remote_read_with_nonzero_exit_even_if_it_produced_output(self):
        with io.BytesIO(b"partial ciphertext") as stream, patch.object(backup.subprocess, "Popen") as popen:
            process = popen.return_value.__enter__.return_value
            process.stdout = stream
            process.wait.return_value = 1
            with self.assertRaisesRegex(RuntimeError, "异地读取校验失败"):
                backup.remote_digest(["rclone"], "backup:db/archive.cms")


class ApprovalGateTests(unittest.TestCase):
    """归档发布必须等父进程显式放行——无放行即超时失败，
    放行出现即通过。上传与回执都在此门之后，门的两边都必须可证。"""

    def test_missing_approval_times_out(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        approval = Path(directory.name) / "notify.approved"
        started = time.monotonic()
        with self.assertRaisesRegex(RuntimeError, "放行超时"):
            backup.wait_for_approval(approval, 1.5)
        self.assertGreaterEqual(time.monotonic() - started, 1.4)
        self.assertFalse(approval.exists(), "超时路径不得意外制造放行文件")

    def test_present_approval_passes_immediately(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        approval = Path(directory.name) / "notify.approved"
        approval.write_text("7\n")
        backup.wait_for_approval(approval, 30)  # 不应抛；抛即测试失败


class ArchiveTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        keys = tempfile.TemporaryDirectory()
        cls.addClassCleanup(keys.cleanup)
        cls.key = Path(keys.name) / "recipient.key"
        cls.certificate = Path(keys.name) / "recipient.crt"
        subprocess.run(
            ["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
             "-subj", "/CN=Backup test", "-days", "1",
             "-keyout", str(cls.key), "-out", str(cls.certificate)],
            check=True, capture_output=True,
        )

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.work = Path(directory.name)
        self.archive = self.work / "archive.cms"
        self.restored = self.work / "restored"

    def create_archive(self):
        bundle = self.work / "bundle"
        bundle.mkdir()
        entries = {
            backup.transfer.MANIFEST: b'{"version": 1}',
            "0.import.surql": b"CREATE backup_fixture:record;",
        }
        for name, data in entries.items():
            (bundle / name).write_bytes(data)
        backup.archive(bundle, self.archive, self.certificate)
        return entries

    def test_round_trip_restores_manifest_and_dump_as_private_files(self):
        expected = self.create_archive()
        backup.unpack(self.archive, self.restored, self.certificate, self.key)

        with tarfile.open(self.work / "restore.tar", "r:gz") as tar:
            self.assertEqual(set(tar.getnames()), set(expected))
        restored = {path.name: path.read_bytes() for path in self.restored.iterdir()}
        self.assertEqual(restored, expected)
        self.assertEqual(stat.S_IMODE(self.restored.stat().st_mode), 0o700)
        for name in restored:
            self.assertEqual(stat.S_IMODE((self.restored / name).stat().st_mode), 0o600)

    def test_tampered_ciphertext_is_rejected_before_extraction(self):
        self.create_archive()
        ciphertext = bytearray(self.archive.read_bytes())
        ciphertext[len(ciphertext) // 2] ^= 1
        self.archive.write_bytes(ciphertext)

        with self.assertRaises(subprocess.CalledProcessError):
            backup.unpack(self.archive, self.restored, self.certificate, self.key)
        self.assertFalse(self.restored.exists())

    def test_rejects_tar_path_traversal_inside_authenticated_archive(self):
        plaintext = self.work / "unsafe.tar"
        data = b"unexpected dump"
        with tarfile.open(plaintext, "w") as tar:
            entry = tarfile.TarInfo("../escaped.import.surql")
            entry.size = len(data)
            tar.addfile(entry, io.BytesIO(data))
        self.encrypt_tar(plaintext)

        with self.assertRaisesRegex(RuntimeError, "归档成员无效"):
            backup.unpack(self.archive, self.restored, self.certificate, self.key)
        self.assertEqual(list(self.restored.iterdir()), [])
        self.assertFalse((self.work / "escaped.import.surql").exists())

    def test_restores_legacy_uncompressed_archive(self):
        plaintext = self.work / "legacy.tar"
        data = b'{"version": 1}'
        with tarfile.open(plaintext, "w") as tar:
            entry = tarfile.TarInfo(backup.transfer.MANIFEST)
            entry.size = len(data)
            tar.addfile(entry, io.BytesIO(data))
        self.encrypt_tar(plaintext)

        backup.unpack(self.archive, self.restored, self.certificate, self.key)
        self.assertEqual((self.restored / backup.transfer.MANIFEST).read_bytes(), data)

    def encrypt_tar(self, plaintext):
        subprocess.run(
            ["openssl", "cms", "-encrypt", "-binary", "-stream", "-aes-256-gcm",
             "-outform", "DER", "-in", str(plaintext), "-out", str(self.archive), str(self.certificate)],
            check=True, capture_output=True,
        )


class CommandTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.addCleanup(os.umask, os.umask(0o077))
        scratch = Path(directory.name)
        rclone_config = scratch / "fixture.conf"
        rclone_config.touch(mode=0o600)
        self.key = scratch / "fixture.key"
        self.key.touch(mode=0o600)
        self.endpoint = "http://127.0.0.1:1"
        self.fork_sha = "a" * 40
        self.args = [
            "--endpoint", self.endpoint, "--git-sha", self.fork_sha,
            "--credentials", str(scratch / "unused.json"), "--scratch", directory.name,
            "--certificate", str(scratch / "unused.crt"), "--rclone-config", str(rclone_config),
            "--remote", "backup:db/fixture",
        ]

    def test_accepts_both_backends_for_backup_and_restore_and_defaults_to_rocksdb(self):
        checksum = "b" * 64
        modes = {
            "backup": ["--confirm-fenced-source"],
            "restore": ["--confirm-isolated-target", "--key", str(self.key),
                        "--object", "surrealdb-20261127T082946337568Z.cms", "--sha256", checksum],
        }
        for mode, mode_args in modes.items():
            for backend in ("tikv", "rocksdb", None):
                with self.subTest(mode=mode, backend=backend):
                    selection = ["--backend", backend] if backend else []
                    output = io.StringIO()
                    with (
                        patch.object(sys, "argv", [str(SCRIPT), mode, *self.args, *mode_args, *selection]),
                        patch.object(backup.transfer, "check_server") as check_server,
                        patch.object(backup.transfer, "export_bundle", return_value={"databases": 1}),
                        patch.object(backup.transfer, "restore_bundle", return_value={"databases": 1}),
                        patch.object(backup, "credentials", return_value=("fixture", "fixture")),
                        patch.object(backup, "archive"),
                        patch.object(backup, "unpack"),
                        patch.object(backup, "run"),
                        patch.object(backup.upgrade, "digest", return_value=checksum),
                        patch.object(backup, "remote_digest", return_value=checksum),
                        redirect_stdout(output),
                    ):
                        backup.main()
                    expected = backend or "rocksdb"
                    check_server.assert_called_once_with(self.endpoint, expected, self.fork_sha)
                    receipt = json.loads(output.getvalue())
                    self.assertEqual(receipt["backend"], expected)
                    self.assertEqual(receipt["mode"], mode)

    def test_notify_export_complete_written_after_export_before_archive(self):
        scratch = Path(self.args[self.args.index("--scratch") + 1])
        marker = scratch / "export-complete"
        calls = []
        output = io.StringIO()
        with (
            patch.object(sys, "argv", [str(SCRIPT), "backup", *self.args,
                                       "--confirm-fenced-source",
                                       "--notify-export-complete", str(marker)]),
            patch.object(backup.transfer, "check_server"),
            patch.object(backup.transfer, "export_bundle", return_value={"databases": 1}),
            patch.object(backup, "credentials", return_value=("fixture", "fixture")),
            patch.object(backup, "archive", side_effect=lambda *a: calls.append("archive")),
            patch.object(backup, "run"),
            patch.object(backup.upgrade, "digest", return_value="c" * 64),
            patch.object(backup, "remote_digest", return_value="c" * 64),
            redirect_stdout(output),
        ):
            backup.main()
        self.assertTrue(marker.exists())
        self.assertEqual(marker.read_text(), "export-complete\n")
        self.assertEqual(calls, ["archive"])
        self.assertEqual(os.stat(marker).st_mode & 0o777, 0o600)

    def test_persistent_receipt_only_after_matching_readback(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        dest = Path(temp.name).resolve()
        data = b"encrypted fixture"
        sha = hashlib.sha256(data).hexdigest()

        def synthetic_archive(_bundle, file, _certificate):
            file.write_bytes(data)

        for readback in ("b" * 64, sha):
            with (
                patch.object(sys, "argv", [str(SCRIPT), "backup", *self.args,
                                           "--confirm-fenced-source", "--receipt-dir", str(dest)]),
                patch.object(backup.transfer, "check_server"),
                patch.object(backup.transfer, "export_bundle", return_value={}),
                patch.object(backup, "credentials", return_value=("fixture", "fixture")),
                patch.object(backup, "archive", side_effect=synthetic_archive),
                patch.object(backup, "run"),
                patch.object(backup, "remote_digest", return_value=readback),
                redirect_stdout(io.StringIO()),
            ):
                if readback != sha:
                    with self.assertRaisesRegex(RuntimeError, "异地对象校验失败"):
                        backup.main()
                    self.assertFalse(list(dest.iterdir()))
                else:
                    backup.main()

        (receipt,) = dest.iterdir()
        self.assertEqual(stat.S_IMODE(receipt.stat().st_mode), 0o640)
        self.assertEqual(json.loads(receipt.read_text()), dict(
            version=1, remote="backup:db/fixture", object=receipt.name.removesuffix(".receipt.json"),
            bytes=len(data), sha256=sha))

    def test_failed_restore_preserves_import_detail_logs_in_scratch(self):
        scratch = Path(self.args[self.args.index("--scratch") + 1])
        checksum = "b" * 64
        detail = b"HTTP 422\nquery timeout fixture"

        def fail_restore(_endpoint, _auth, bundle, _rotation):
            bundle.mkdir(exist_ok=True)
            (bundle / "0.import.surql.import.stderr.log").write_bytes(detail)
            raise RuntimeError("database HTTP import failed")

        with (
            patch.object(sys, "argv", [str(SCRIPT), "restore", *self.args,
                                       "--confirm-isolated-target", "--key", str(self.key),
                                       "--object", "surrealdb-20261127T082946337568Z.cms",
                                       "--sha256", checksum]),
            patch.object(backup.transfer, "check_server"),
            patch.object(backup, "credentials", return_value=("fixture", "fixture")),
            patch.object(backup, "run"),
            patch.object(backup, "unpack"),
            patch.object(backup.upgrade, "digest", return_value=checksum),
            patch.object(backup.transfer, "restore_bundle", side_effect=fail_restore),
        ):
            with self.assertRaisesRegex(RuntimeError, "导入明细已保存在 scratch"):
                backup.main()
        logs = list(scratch.glob("*.import.stderr.log"))
        self.assertEqual(len(logs), 1)
        self.assertEqual(logs[0].read_bytes(), detail)
        self.assertEqual(stat.S_IMODE(logs[0].stat().st_mode), 0o600)

    def test_restore_refuses_receipt_output(self):
        with patch.object(sys, "argv", [str(SCRIPT), "restore", *self.args, "--receipt-dir", "/tmp"]):
            with self.assertRaisesRegex(RuntimeError, "恢复不能写备份回执"):
                backup.main()

    def test_invalid_backend_is_rejected_by_argument_parser(self):
        result = subprocess.run(
            [sys.executable, str(SCRIPT), "backup", *self.args, "--backend", "invalid-engine"],
            capture_output=True, encoding="utf-8", check=False,
        )
        self.assertEqual(result.returncode, 2)
        self.assertEqual(result.stdout, "")
        self.assertIn("argument --backend: invalid choice: 'invalid-engine'", result.stderr)

    def test_unconfirmed_backup_exits_nonzero_without_success_receipt(self):
        result = subprocess.run(
            [sys.executable, str(SCRIPT), "backup", *self.args],
            capture_output=True, encoding="utf-8", check=False,
        )
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stdout, "")
        self.assertEqual(result.stderr.strip(), "备份要求已有写围栏覆盖全部数据库写入者")


if __name__ == "__main__":
    unittest.main()
