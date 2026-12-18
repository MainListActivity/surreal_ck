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


class TestNewConfigCoverage(unittest.TestCase):
    """新增配置项覆盖检查：假二进制=含 clap 连写 blob 的文本文件（strings 可读）。"""

    def make_bin(self, directory, name, blob):
        path = Path(directory) / name
        path.write_text("#!/bin/sh\n# blob filler\n" + blob + "\n")
        path.chmod(0o755)
        return str(path)

    def run_nc(self, cand, base, env_text):
        import subprocess as sp
        d = tempfile.mkdtemp()
        envf = Path(d) / "prod.env"
        envf.write_text(env_text)
        # 直接调用脚本的函数级逻辑太重——走整脚本最低成本路径不可行（需全套资产），
        # 改为直接 import 模块调 check_new_config。
        sys.path.insert(0, str(HERE))
        import importlib.util
        spec = importlib.util.spec_from_file_location("verify", SCRIPT)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        mod.RESULTS.clear()
        return mod.check_new_config(cand, base, str(envf)), [r for r in mod.RESULTS]

    def test_mutation_detected_and_missing_fails(self):
        d = tempfile.mkdtemp()
        base = self.make_bin(d, "base", "tikv_keyspacetikv_gc_enabledtikv_sole_catalog_writeru")
        cand = self.make_bin(d, "cand", "tikv_keyspacetikv_mutation_size_limittikv_gc_enabledtikv_sole_catalog_writeru")
        ok, results = self.run_nc(cand, base, "SURREAL_TIKV_GC_ENABLED=1\n")
        self.assertFalse(ok)
        item, _, reason = results[-1]
        self.assertEqual(item, "new_config")
        self.assertIn("SURREAL_TIKV_MUTATION_SIZE_LIMIT", reason)

    def test_mutation_present_passes(self):
        d = tempfile.mkdtemp()
        base = self.make_bin(d, "base", "tikv_keyspacetikv_gc_enabledtikv_sole_catalog_writeru")
        cand = self.make_bin(d, "cand", "tikv_keyspacetikv_mutation_size_limittikv_gc_enabledtikv_sole_catalog_writeru")
        ok, _ = self.run_nc(cand, base, "SURREAL_TIKV_MUTATION_SIZE_LIMIT=16777216\n")
        self.assertTrue(ok)

    def test_glue_artifact_not_flagged(self):
        # sole_catalog_writer 后的粘合尾巴（u/nextword）不应误报
        d = tempfile.mkdtemp()
        base = self.make_bin(d, "base", "tikv_sole_catalog_writerxyzabc")
        cand = self.make_bin(d, "cand", "tikv_sole_catalog_writeru")
        ok, results = self.run_nc(cand, base, "")
        self.assertTrue(ok, str(results))


if __name__ == "__main__":
    unittest.main()
