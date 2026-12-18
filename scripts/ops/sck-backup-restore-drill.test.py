#!/usr/bin/env python3
"""sck-backup-restore-drill 端到端测试：mock rclone + 真实 openssl cms 往返。"""

import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest

ROOT = Path(__file__).resolve().parent
DRILL = ROOT / "sck-backup-restore-drill.py"


def run(*command, **kwargs):
    return subprocess.run(command, check=True, capture_output=True, **kwargs)


class DrillRig:
    """造一份 cms 加密备份 + mock rclone remote，供端到端驱动。"""

    def __init__(self, work):
        self.work = work
        self.remote = work / "remote"
        self.remote.mkdir()
        run("openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
            "-keyout", str(work / "key.pem"), "-out", str(work / "cert.pem"),
            "-days", "1", "-subj", "/CN=drill-test")
        os.chmod(work / "key.pem", 0o600)
        os.chmod(work / "cert.pem", 0o600)
        self._write_mock_rclone()

    def _write_mock_rclone(self):
        shim = self.work / "mock-rclone"
        shim.write_text(
            "#!/bin/sh\n"
            "# mock rclone：lsf/cat 从本地目录读，忽略 --config 参数对\n"
            "while [ $# -gt 0 ]; do\n"
            "  case \"$1\" in\n"
            "    --config) shift 2 ;;\n"
            "    lsf) ls \"${2#mock:}\" ; exit 0 ;;\n"
            "    cat) cat \"${2#mock:}\" ; exit $? ;;\n"
            "    *) shift ;;\n"
            "  esac\n"
            "done\n"
            "exit 2\n")
        shim.chmod(0o755)

    def make_bundle(self, name, dbs):
        """dbs: [(file_index, ns, db, surql_bytes, manifest_counts)]——打成 cms 放进 remote。"""
        bundle = self.work / "bundle-src"
        if bundle.exists():
            shutil.rmtree(bundle)
        bundle.mkdir()
        artifacts = []
        namespaces = {}
        for file_index, ns, db, content, counts in dbs:
            (bundle / f"{file_index}.import.surql").write_bytes(content)
            artifacts.append({"file_index": file_index, "sha256": "0" * 64,
                              "access_key_replacements": 0})
            namespaces.setdefault(ns, {"definition": "", "databases": {}})
            namespaces[ns]["databases"][db] = {"counts": counts}
        manifest = {"version": 2, "catalog": {"namespaces": namespaces,
                                              "defaults": {}, "config": {}},
                    "artifacts": artifacts, "skipped": []}
        (bundle / "transfer.json").write_text(json.dumps(manifest))
        tar_path = self.work / "backup.tar.gz"
        with tarfile.open(tar_path, "w:gz") as tar:
            tar.add(bundle / "transfer.json", arcname="transfer.json")
            for file_index, *_ in dbs:
                tar.add(bundle / f"{file_index}.import.surql", arcname=f"{file_index}.import.surql")
        run("openssl", "cms", "-encrypt", "-binary", "-stream", "-aes-256-gcm",
            "-outform", "DER", "-in", str(tar_path), "-out", str(self.remote / name),
            str(self.work / "cert.pem"))

    def drill_args(self):
        return [
            sys.executable, str(DRILL),
            "--rclone", str(self.work / "mock-rclone"),
            "--rclone-config", str(self.work / "cert.pem"),  # mock 忽略，仅占位过存在性检查
            "--remote", f"mock:{self.remote}",
            "--certificate", str(self.work / "cert.pem"),
            "--key", str(self.work / "key.pem"),
        ]


SURQL_A = (
    b"-- TABLE DATA: person\n"
    b"INSERT [ {id: 1, name: 'a'}, {id: 2, note: \"multi\nline -- not a comment\"} ];\n"
    b"-- a real comment\n"
    b"INSERT [ {id: 3, tricky: '{ braces } [ inside ] string'} ];\n"
    b"-- TABLE DATA: empty_table\n"
    b"-- TABLE DATA: edge\n"
    b"INSERT [ {id: 1} ];\n"
)


def counts_person():
    return {"person": 3, "empty_table": 0, "edge": 1}


class RestoreDrillTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.work = Path(self.temp.name)
        self.rig = DrillRig(self.work)

    def tearDown(self):
        self.temp.cleanup()

    def run_drill(self, extra=()):
        return subprocess.run([*self.rig.drill_args(), *extra],
                              capture_output=True, text=True, timeout=120)

    def seed(self, manifest_counts=None):
        self.rig.make_bundle("surrealdb-20261218T000000000000Z.cms", [
            (0, "main", "alpha", SURQL_A, manifest_counts or counts_person()),
            (1, "main", "beta", b"-- TABLE DATA: t\nINSERT [ {id: 1}, {id: 2} ];\n", {"t": 2}),
        ])

    def test_pass_end_to_end(self):
        self.seed()
        result = self.run_drill()
        self.assertEqual(result.returncode, 0, result.stderr[-500:] + result.stdout[-300:])
        report = json.loads(result.stdout)
        self.assertEqual(report["status"], "pass")
        dbs = {d["db"]: d for d in report["databases"]}
        self.assertEqual(dbs["main/alpha"]["rows"], 4)
        self.assertEqual(dbs["main/alpha"]["tables"], 3)
        self.assertEqual(dbs["main/beta"]["rows"], 2)
        self.assertEqual(report["total_rows"], 6)
        self.assertFalse(report["plaintext_on_disk"])

    def test_production_comparison(self):
        self.seed()
        snapshot = self.work / "prod.json"
        # 真实快照格式：sck-rowcount-snapshot snap 输出 {"counts": {"ns/db/table": n}, ...}
        snapshot.write_text(json.dumps({"counts": {"main/alpha/person": 5, "main/alpha/empty_table": 0,
                                                   "main/alpha/edge": 1, "main/beta/t": 2},
                                        "keyhashes": {}, "errors": []}))
        result = self.run_drill(["--production-rows", str(snapshot)])
        self.assertEqual(result.returncode, 0, result.stderr[-300:])
        report = json.loads(result.stdout)
        rows = {c["db"]: c for c in report["production_comparison"]}
        self.assertEqual(rows["main/alpha"]["diff"], 2)  # 生产多 2 行——备份后自然增长
        self.assertEqual(rows["main/beta"]["diff"], 0)

    def test_manifest_tamper_detected(self):
        self.seed(manifest_counts={"person": 99, "empty_table": 0, "edge": 1})
        result = self.run_drill()
        self.assertNotEqual(result.returncode, 0)
        report = json.loads(result.stdout)
        self.assertEqual(report["status"], "fail")
        self.assertTrue(any("篡改" in m["issue"] or "不一致" in m["issue"]
                            for m in report["manifest_mismatches"]))

    def test_wrong_key_fails_closed(self):
        self.seed()
        run("openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
            "-keyout", str(self.work / "wrong-key.pem"), "-out", str(self.work / "wrong-cert.pem"),
            "-days", "1", "-subj", "/CN=wrong")
        os.chmod(self.work / "wrong-key.pem", 0o600)
        args = self.rig.drill_args()
        args[args.index("--key") + 1] = str(self.work / "wrong-key.pem")
        result = subprocess.run(args, capture_output=True, text=True, timeout=120)
        self.assertNotEqual(result.returncode, 0)
        # 自检或解密失败都行，但绝不能静默通过；错误不得泄露密钥内容
        self.assertNotIn("BEGIN", result.stderr)

    def test_latest_object_selection(self):
        self.rig.make_bundle("surrealdb-20261201T000000000000Z.cms", [
            (0, "main", "old", b"-- TABLE DATA: t\nINSERT [ {id: 1} ];\n", {"t": 1})])
        self.seed()  # 更新的 1218 归档后放，lsf 按名排序应选中它
        result = self.run_drill()
        self.assertEqual(result.returncode, 0, result.stderr[-300:])
        self.assertIn("20261218", json.loads(result.stdout)["object"])


if __name__ == "__main__":
    unittest.main()
