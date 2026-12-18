#!/usr/bin/env python3
"""sck-candidate-verify 静态核对逻辑测试：fabricate 最小候选目录，验证通过与篡改检出。"""
import hashlib
import io
import json
import subprocess
import sys
import tarfile
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).parent
SCRIPT = HERE / "sck-candidate-verify.py"
SHA = "a" * 40
CAP_SHA256 = "2881a3949bf865a7c63e833fe0eb8dc520d67266060dc3a2854a2b30422c6411"
AMD64_M = "sha256:" + "4" * 64
ARM64_M = "sha256:" + "5" * 64
INDEX_D = "sha256:" + "6" * 64


def build_assets(root, tamper=None):
    root = Path(root)
    cap = json.dumps({"x": 1}).encode()
    cap_hash = hashlib.sha256(cap).hexdigest()
    inner_index = {"manifests": [
        {"digest": AMD64_M, "platform": {"os": "linux", "architecture": "amd64"}},
        {"digest": ARM64_M, "platform": {"os": "linux", "architecture": "arm64"}},
        {"digest": "sha256:" + "7" * 64, "platform": {"os": "unknown", "architecture": "unknown"}},
    ]}
    inner_bytes = json.dumps(inner_index).encode()
    outer_index = {"manifests": [{"digest": INDEX_D, "platform": {"os": "linux", "architecture": "amd64"}}]}
    oci = root / "native-quota-image.oci.tar"
    with tarfile.open(oci, "w") as tf:
        for name, data in (("index.json", json.dumps(outer_index).encode()),
                           (f"blobs/sha256/{INDEX_D[7:]}", inner_bytes)):
            ti = tarfile.TarInfo(name)
            ti.size = len(data)
            tf.addfile(ti, io.BytesIO(data))
    digest = INDEX_D
    receipt = {
        "format_version": 1, "channel": "candidate",
        "capability": {"document": "native-quota-capabilities.json", "git_sha": SHA,
                       "release": "4.0.1-native-quota.6", "sha256": cap_hash, "storage_backend": "tikv"},
        "cli": {"git_sha": SHA, "release": "4.0.1-native-quota.6",
                "artifacts": [{"architecture": "amd64", "name": "surreal-native-quota.linux-amd64.tgz",
                               "sha256": hashlib.sha256(b"tgz").hexdigest()}]},
        "image": {"digest": digest, "immutable_tags": [f"sha-{SHA}-tikv"], "labels": {}},
    }
    if tamper == "backend":
        receipt["capability"]["storage_backend"] = "rocksdb"
    if tamper == "sha-mismatch":
        receipt["cli"]["git_sha"] = "b" * 40
    files = {
        "native-quota-capabilities.json": cap,
        "native-quota-release-candidate.json": json.dumps(receipt).encode(),
        "native-quota-image.identity.json": json.dumps({
            "index_digest": digest,
            "platforms": {"amd64": {"manifest_digest": AMD64_M}, "arm64": {"manifest_digest": ARM64_M}}}).encode(),
        "surreal-native-quota.linux-amd64.tgz": b"tgz",
    }
    if tamper == "corrupt-file":
        files["surreal-native-quota.linux-amd64.tgz"] = b"tampered"
    for name, data in files.items():
        (root / name).write_bytes(data)
    with open(root / "SHA256SUMS", "w") as f:
        for path in sorted(root.iterdir()):
            if path.name == "SHA256SUMS":
                continue
            f.write(f"{hashlib.sha256(path.read_bytes()).hexdigest()}  {path.name}\n")


def run_verify(assets):
    return subprocess.run([sys.executable, "-B", str(SCRIPT), "--assets", str(assets), "--skip-runtime",
                           "--expect-sha", SHA], capture_output=True, text=True)


class TestCandidateVerify(unittest.TestCase):
    def make(self, tamper=None):
        d = tempfile.mkdtemp()
        build_assets(d, tamper)
        return d

    def test_clean_passes(self):
        r = run_verify(self.make())
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("总体：通过", r.stdout)

    def test_corrupt_file_fails(self):
        r = run_verify(self.make("corrupt-file"))
        self.assertEqual(r.returncode, 1)
        self.assertIn("sha256sums", r.stdout)
        self.assertIn("不通过", r.stdout)

    def test_wrong_backend_fails(self):
        r = run_verify(self.make("backend"))
        self.assertEqual(r.returncode, 1)
        self.assertIn("不是 tikv", r.stdout)

    def test_sha_mismatch_fails(self):
        r = run_verify(self.make("sha-mismatch"))
        self.assertEqual(r.returncode, 1)
        self.assertIn("git_sha", r.stdout)

    def test_missing_receipt_fails(self):
        d = self.make()
        (Path(d) / "native-quota-release-candidate.json").unlink()
        # receipt 删除后 SHA256SUMS 也对不上——两项都应不通过，核心是退出码 1
        r = run_verify(d)
        self.assertEqual(r.returncode, 1)


if __name__ == "__main__":
    unittest.main()
