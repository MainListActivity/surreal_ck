#!/usr/bin/env python3
"""Offline tests for the production fork pin and archive verifiers."""
from contextlib import redirect_stderr, redirect_stdout
import gzip
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import subprocess
import tarfile
import tempfile
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
SPEC = importlib.util.spec_from_file_location("production_fork", HERE / "production-fork.py")
m = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(m)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def add(archive, name, data, *, link=None):
    entry = tarfile.TarInfo(name)
    if link is not None:
        entry.type = tarfile.SYMTYPE
        entry.linkname = link
    else:
        entry.size = len(data)
    archive.addfile(entry, io.BytesIO(data) if link is None else None)


class PinTests(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.root = Path(work.name)
        self.pin_file = self.root / "production-fork.json"
        self.env_file = self.root / ".env.example"
        self.pin = m.load_pin()
        self.env_line = f"# {m.IMAGE_REPO}@{self.pin['image_index_digest']}\n"
        self.pin_file.write_text(json.dumps(self.pin))
        self.env_file.write_text(self.env_line)

    def test_valid_pin_and_env_example_agree(self):
        self.assertEqual(m.load_pin(self.pin_file, self.env_file), self.pin)

    def test_missing_duplicate_and_mismatched_env_references_fail_before_download(self):
        for env, expectation in (("", "exactly one"), (self.env_line * 2, "exactly one"),
                                 (f"# {m.IMAGE_REPO}@sha256:{'0' * 64}\n", "differs")):
            with self.subTest(env=env):
                self.env_file.write_text(env)
                with self.assertRaisesRegex(m.VerificationError, expectation):
                    m.load_pin(self.pin_file, self.env_file)

    def test_duplicate_json_and_commit_version_or_release_tag_mismatch_are_rejected(self):
        self.pin_file.write_text(json.dumps(self.pin).replace('"schema": 1,', '"schema": 1, "schema": 1,'))
        with self.assertRaisesRegex(m.VerificationError, "duplicate"):
            m.load_pin(self.pin_file, self.env_file)
        for fields, expected in (({"release_tag": "native-quota-runtime-000000000000"}, "tag does not match"),
                                 ({"version": "4.0.1-native-quota.5+sha.000000000000"}, "version does not match"),
                                 ({"release_repository": "example/example"}, "unapproved")):
            with self.subTest(fields=fields):
                self.pin_file.write_text(json.dumps(dict(self.pin, **fields)))
                with self.assertRaisesRegex(m.VerificationError, expected):
                    m.load_pin(self.pin_file, self.env_file)

    def legacy_memory_pin(self):
        # This models the transitional legacy profile, not whichever asset is active.
        return {
            "release_repository": m.MEMORY_RELEASE_REPO,
            "release_tag": "sck-4.0.1-native-quota.1",
            "commit": m.LEGACY_MEMORY_COMMIT,
            "version": f"4.0.1-native-quota.1+sha.{m.LEGACY_MEMORY_COMMIT[:12]}",
            "amd64_archive_sha256": sha(b"legacy test archive"),
            "amd64_binary_sha256": sha(b"legacy test ELF"),
            "reason": "Temporary compatibility for memory fixtures.",
        }

    def test_legacy_memory_pin_has_its_own_source_commit_hash_and_reason(self):
        profile = self.legacy_memory_pin()
        self.pin_file.write_text(json.dumps(dict(self.pin, memory_compat=profile)))
        self.assertEqual(m.load_pin(self.pin_file, self.env_file)["memory_compat"], profile)
        self.assertNotEqual(profile["commit"], self.pin["commit"])
        self.assertNotEqual(profile["amd64_binary_sha256"], self.pin["amd64_binary_sha256"])
        self.assertNotEqual(profile["amd64_archive_sha256"], self.pin["amd64_archive_sha256"])
        for fields, failure in (({"release_repository": m.RELEASE_REPO}, "unapproved"),
                                ({"release_tag": self.pin["release_tag"]}, "tag does not match"),
                                ({"reason": ""}, "document why"), ({"amd64_binary_sha256": "x"}, "SHA-256")):
            with self.subTest(fields=fields):
                self.pin_file.write_text(json.dumps(dict(self.pin, memory_compat=dict(profile, **fields))))
                with self.assertRaisesRegex(m.VerificationError, failure):
                    m.load_pin(self.pin_file, self.env_file)

    def test_only_explicit_memory_option_can_select_legacy_release(self):
        legacy = self.legacy_memory_pin()
        source = dict(self.pin, memory_compat=legacy)
        for cli_flags, permitted in (([], source), (["--compat-memory"], legacy)):
            with self.subTest(flags=cli_flags):
                target = self.root / "fork"
                env = self.root / "env"
                env.write_text("")
                def fixture_extract(_pin, _archive, staged):
                    staged.write_bytes(b"no real process spawned")
                    return "version"
                argv = ["production-fork.py", "extract", str(target), "--github-env", str(env), *cli_flags]
                with (patch.object(m, "load_pin", return_value=source),
                      patch.object(m, "download") as get,
                      patch.object(m, "extract_binary", side_effect=fixture_extract),
                      patch.object(m.sys, "argv", argv), redirect_stdout(io.StringIO())):
                    m.main()
                    self.assertIs(get.call_args.args[0], permitted)
                self.assertIn(f"FORK_EXPECTED_COMMIT={permitted['commit']}", env.read_text())
        # An invalid production download fails and never silently tries the older binary.
        with (patch.object(m, "load_pin", return_value=self.pin),
              patch.object(m, "download", side_effect=OSError) as get,
              patch.object(m.sys, "argv", ["production-fork.py", "extract", str(self.root / "failure")]),
              redirect_stderr(io.StringIO())):
            with self.assertRaises(SystemExit) as e:
                m.main()
            self.assertEqual(e.exception.code, 1)
            self.assertEqual(get.call_count, 1)
            self.assertIs(get.call_args.args[0], self.pin)

    def ci_memory_release(self):
        binary = b"\x7fELF\x02\x01" + bytes(12) + b"\x3e\x00" + b"CI-only fake ELF; never executed"
        archive = self.root / "surreal-native-quota.linux-amd64.tgz"
        with gzip.open(archive, "wb") as compressed, tarfile.open(fileobj=compressed, mode="w|") as out:
            add(out, "surreal", binary)
        compat = {
            "release_repository": m.MEMORY_RELEASE_REPO,
            "release_tag": f"sck-{self.pin['version'].split('+', 1)[0]}-ci-only-memory-cli-{self.pin['commit'][:12]}",
            "commit": self.pin["commit"],
            "version": self.pin["version"],
            "amd64_archive_sha256": sha(archive.read_bytes()),
            "amd64_binary_sha256": sha(binary),
            "reason": "CI-only memory fixture, same source as production.",
        }
        role = {
            "schema": 1,
            "role": "ci-only-memory",
            "commit": compat["commit"],
            "version": f"{compat['version']} for linux on x86_64",
            "platform": "linux/amd64",
            "features": ["allocator", "jwks", "cjk", "storage-rocksdb", "storage-tikv", "storage-mem", "cli"],
            "asset": "surreal-native-quota-ci-only-memory.linux-amd64.tgz",
            "archive_sha256": compat["amd64_archive_sha256"],
            "binary_sha256": compat["amd64_binary_sha256"],
            "workflow_run": "https://github.com/MainListActivity/surrealdb/actions/runs/123",
        }
        path = self.root / (role["asset"] + ".role.json")
        path.write_text(json.dumps(role))
        compat["role_manifest_sha256"] = sha(path.read_bytes())
        return compat, role, path, archive, binary

    def test_ci_only_pin_requires_same_full_source_role_digest_and_distinct_artifact_digests(self):
        compat, _, _, _, _ = self.ci_memory_release()
        self.pin_file.write_text(json.dumps(dict(self.pin, memory_compat=compat)))
        self.assertEqual(m.load_pin(self.pin_file, self.env_file)["memory_compat"], compat)
        other = "1" * 40
        other_version = compat["version"].split("+", 1)[0] + "+sha." + other[:12]
        for fields, failure in (
            ({"commit": other, "version": other_version,
              "release_tag": f"sck-{other_version.split('+', 1)[0]}-ci-only-memory-cli-{other[:12]}"},
             "same full source commit"),
            ({"release_tag": self.pin["release_tag"]}, "tag does not match"),
            ({"role_manifest_sha256": "bad"}, "role manifest SHA-256"),
            ({"release_tag": compat["release_tag"].replace("-memory-cli-", "-memory-")}, "tag does not match"),
            ({"amd64_archive_sha256": self.pin["amd64_archive_sha256"]}, "distinct"),
            ({"amd64_binary_sha256": self.pin["amd64_binary_sha256"]}, "distinct"),
        ):
            with self.subTest(fields=fields):
                self.pin_file.write_text(json.dumps(dict(self.pin, memory_compat=dict(compat, **fields))))
                with self.assertRaisesRegex(m.VerificationError, failure):
                    m.load_pin(self.pin_file, self.env_file)
        legacy_shaped = {key: value for key, value in compat.items() if key != "role_manifest_sha256"}
        legacy_shaped["release_tag"] = "sck-" + compat["version"].split("+", 1)[0]
        self.pin_file.write_text(json.dumps(dict(self.pin, memory_compat=legacy_shaped)))
        with self.assertRaisesRegex(m.VerificationError, "existing legacy"):
            m.load_pin(self.pin_file, self.env_file)

    def test_ci_only_role_manifest_requires_fixed_identity_features_and_bound_artifact_digests(self):
        compat, role, path, _, _ = self.ci_memory_release()
        self.assertEqual(m.verify_ci_memory_manifest(compat, path), role["version"])
        path.write_text(json.dumps(dict(role, role="production")))
        with self.assertRaisesRegex(m.VerificationError, "manifest SHA-256 mismatch"):
            m.verify_ci_memory_manifest(compat, path)
        for fields, failure in (
            ({"role": "production"}, "CI-only memory role"),
            ({"schema": True}, "manifest schema"),
            ({"platform": "linux/arm64"}, "manifest platform"),
            ({"commit": "0" * 40}, "manifest source"),
            ({"version": role["version"].replace("x86_64", "aarch64")}, "runtime version"),
            ({"features": role["features"][:-1]}, "manifest features"),
            ({"features": [*role["features"], "default"]}, "manifest features"),
            ({"asset": m.AMD64_ASSET}, "manifest asset"),
            ({"archive_sha256": "0" * 64}, "manifest archive digest"),
            ({"binary_sha256": "0" * 64}, "manifest binary digest"),
            ({"workflow_run": "https://github.com/example/elsewhere/actions/runs/123"}, "workflow run"),
        ):
            with self.subTest(fields=fields):
                path.write_text(json.dumps(dict(role, **fields)))
                with self.assertRaisesRegex(m.VerificationError, failure):
                    m.verify_ci_memory_manifest(dict(compat, role_manifest_sha256=sha(path.read_bytes())), path)
        payload = json.dumps(role).replace('"schema": 1', '"schema": 1, "schema": 1')
        path.write_text(payload)
        with self.assertRaisesRegex(m.VerificationError, "duplicate"):
            m.verify_ci_memory_manifest(dict(compat, role_manifest_sha256=sha(path.read_bytes())), path)
        path.write_bytes(b" " * 8193)
        with self.assertRaisesRegex(m.VerificationError, "manifest size"):
            m.verify_ci_memory_manifest(dict(compat, role_manifest_sha256=sha(path.read_bytes())), path)

    def test_normal_pinned_download_has_attempt_and_total_deadlines(self):
        compat, role, path, _, _ = self.ci_memory_release()
        with patch.object(m.subprocess, "run") as curl:
            for pin, asset, seconds in ((self.pin, m.AMD64_ASSET, 60),
                                        (self.pin, m.OCI_ASSET, 180),
                                        (compat, role["asset"], 60),
                                        (compat, path.name, 60)):
                with self.subTest(asset=asset):
                    m.download(pin, asset, self.root / "out")
                    args = curl.call_args.args[0]
                    for flag, value in (("--connect-timeout", "10"), ("--max-time", str(seconds)),
                                        ("--retry", "1"), ("--retry-max-time", str(seconds + 5)),
                                        ("--proto", "=https"), ("--proto-redir", "=https")):
                        self.assertEqual(args[args.index(flag) + 1], value)
                    self.assertEqual(curl.call_args.kwargs["timeout"], seconds * 2 + 10)
                    self.assertTrue(curl.call_args.kwargs["check"])

    def test_ci_only_download_names_cannot_cross_repository_roles(self):
        compat, role, path, _, _ = self.ci_memory_release()
        with patch.object(m.subprocess, "run") as curl:
            for pin, asset in ((self.pin, role["asset"]), (self.pin, path.name),
                               (compat, m.AMD64_ASSET), (compat, m.OCI_ASSET),
                               (self.legacy_memory_pin(), role["asset"])):
                with self.subTest(asset=asset), self.assertRaisesRegex(m.VerificationError, "unapproved"):
                    m.download(pin, asset, self.root / "out")
            curl.assert_not_called()
            for asset in (role["asset"], path.name):
                m.download(compat, asset, self.root / "out")
                self.assertIn(f"https://github.com/{m.MEMORY_RELEASE_REPO}/releases/download/{compat['release_tag']}/{asset}",
                              curl.call_args.args[0])

    def test_renamed_ci_only_tar_and_elf_are_rejected_by_production_before_execution(self):
        _, _, _, disguised_archive, binary = self.ci_memory_release()
        disguised_binary = self.root / "surreal"
        disguised_binary.write_bytes(binary)
        with patch.object(m.subprocess, "run") as version:
            with self.assertRaisesRegex(m.VerificationError, "archive SHA-256 mismatch"):
                m.extract_binary(self.pin, disguised_archive, self.root / "would-be-production")
            with self.assertRaisesRegex(m.VerificationError, "binary SHA-256 mismatch"):
                m.verify_binary(self.pin, disguised_binary)
            version.assert_not_called()
        self.assertFalse((self.root / "would-be-production").exists())

    def test_default_extractor_rejects_misdelivered_test_archive_without_testing_old_or_new_memory(self):
        compat, _, _, archive, _ = self.ci_memory_release()
        pin = dict(self.pin, memory_compat=compat)
        target = self.root / "production-destination"
        env = self.root / "env"
        argv = ["production-fork.py", "extract", str(target), "--github-env", str(env)]

        def download(requested_pin, asset, dest):
            self.assertIs(requested_pin, pin)
            self.assertEqual(asset, m.AMD64_ASSET)
            dest.write_bytes(archive.read_bytes())

        with (patch.object(m, "load_pin", return_value=pin),
              patch.object(m, "download", side_effect=download) as fetch,
              patch.object(m.subprocess, "run") as execute,
              patch.object(m.sys, "argv", argv), redirect_stderr(io.StringIO()) as stderr):
            with self.assertRaises(SystemExit) as status:
                m.main()
            self.assertEqual(status.exception.code, 1)
            self.assertIn("archive SHA-256 mismatch", stderr.getvalue())
            fetch.assert_called_once()
            execute.assert_not_called()
        self.assertFalse(target.exists())
        self.assertFalse(env.exists())

    def test_only_explicit_memory_path_uses_new_asset_and_stops_at_invalid_role_or_binary_version(self):
        compat, role, path, archive, binary = self.ci_memory_release()
        release = dict(self.pin, memory_compat=compat)
        target = self.root / "staged-output"
        env = self.root / "env"
        argv = ["production-fork.py", "extract", str(target), "--github-env", str(env), "--compat-memory"]

        def download(pin, asset, dest):
            self.assertIs(pin, compat)
            source = {path.name: path, role["asset"]: archive}[asset]
            dest.write_bytes(source.read_bytes())

        for corrupt in ("role", "version", None):
            with self.subTest(corrupt=corrupt):
                path.write_text(json.dumps(dict(role, role="production") if corrupt == "role" else role))
                runtime = role["version"].replace("x86_64", "amd64") if corrupt == "version" else role["version"]
                with (patch.object(m, "load_pin", return_value=release),
                      patch.object(m, "download", side_effect=download) as get,
                      patch.object(m.subprocess, "run", return_value=subprocess.CompletedProcess([], 0,
                                   stdout=runtime + "\n")) as execute,
                      patch.object(m.sys, "argv", argv), redirect_stdout(io.StringIO()),
                      redirect_stderr(io.StringIO())):
                    if corrupt:
                        with self.assertRaises(SystemExit) as status:
                            m.main()
                        self.assertEqual(status.exception.code, 1)
                        self.assertFalse(target.exists())
                        self.assertFalse(env.exists())
                    else:
                        m.main()
                        self.assertEqual(target.read_bytes(), binary)
                        self.assertIn(f"FORK_EXPECTED_COMMIT={compat['commit']}", env.read_text())
                    assets = [call.args[1] for call in get.call_args_list]
                    self.assertEqual(assets, [path.name] if corrupt == "role" else [path.name, role["asset"]])
                    if corrupt == "role":
                        execute.assert_not_called()
                    else:
                        execute.assert_called_once()
                        self.assertEqual(execute.call_args.args[0][1:], ["version"])

    def test_runtime_match_is_exact_not_a_substring(self):
        good = f"{self.pin['version']} for linux on x86_64"
        self.assertEqual(m.verify_version(self.pin, good + "\n"), good)
        for version in (good.replace("x86_64", "aarch64"), good.replace("linux", "windows"),
                        "prefix " + good, good + " extra", good.replace(self.pin["commit"][:12], "0" * 12)):
            with self.subTest(version=version):
                with self.assertRaisesRegex(m.VerificationError, "runtime version"):
                    m.verify_version(self.pin, version)

    def binary_archive(self, header=b"\x7fELF\x02\x01" + bytes(12) + b"\x3e\x00", link=None):
        binary = header + b"offline fixture; never executed"
        path = self.root / "cli.tgz"
        with gzip.open(path, "wb") as compressed, tarfile.open(fileobj=compressed, mode="w|") as archive:
            add(archive, "surreal", binary, link=link)
        self.pin["amd64_archive_sha256"] = sha(path.read_bytes())
        self.pin["amd64_binary_sha256"] = sha(binary)
        return path

    def test_archive_hash_must_match_before_extracting_any_bytes(self):
        archive = self.binary_archive()
        self.pin["amd64_archive_sha256"] = "0" * 64
        output = self.root / "surreal"
        with self.assertRaisesRegex(m.VerificationError, "archive SHA-256 mismatch"):
            m.extract_binary(self.pin, archive, output)
        self.assertFalse(output.exists())

    def test_inner_hash_and_elf_architecture_checked_before_version_execution(self):
        archive = self.binary_archive()
        output = self.root / "surreal"
        self.pin["amd64_binary_sha256"] = "0" * 64
        with patch.object(m.subprocess, "run") as run:
            with self.assertRaisesRegex(m.VerificationError, "binary SHA-256 mismatch"):
                m.extract_binary(self.pin, archive, output)
            run.assert_not_called()
        output.unlink()
        archive = self.binary_archive(header=b"\x7fELF\x02\x01" + bytes(12) + b"\xb7\x00")
        with patch.object(m.subprocess, "run") as run:
            with self.assertRaisesRegex(m.VerificationError, "not ELF64 x86-64"):
                m.extract_binary(self.pin, archive, output)
            run.assert_not_called()

    def test_unverified_tar_links_are_not_followed(self):
        path = self.binary_archive(link="not-surreal")
        out = self.root / "surreal"
        with self.assertRaisesRegex(m.VerificationError, "regular surreal"):
            m.extract_binary(self.pin, path, out)
        self.assertFalse(out.exists())

    def test_valid_archive_runs_only_version_after_two_hash_checks(self):
        path = self.binary_archive()
        out = self.root / "surreal"
        version = f"{self.pin['version']} for linux on x86_64"
        with patch.object(m.subprocess, "run", return_value=subprocess.CompletedProcess(
                [str(out), "version"], 0, stdout=version + "\n")) as run:
            self.assertEqual(m.extract_binary(self.pin, path, out), version)
            self.assertEqual(run.call_args.args[0], [str(out), "version"])

    def make_oci(self, *, revision=None, os_name="linux", platform_arch="amd64", config_arch="amd64",
                 corrupt_index=False):
        blobs = {}

        def descriptor(media_type, body):
            raw = json.dumps(body, separators=(",", ":")).encode()
            digest = sha(raw)
            blobs["blobs/sha256/" + digest] = raw
            return {"mediaType": media_type, "size": len(raw), "digest": "sha256:" + digest}

        config = descriptor(m.CONFIG_TYPE, {
            "os": os_name, "architecture": config_arch,
            "config": {"Labels": {"org.opencontainers.image.revision": revision or self.pin["commit"]}},
        })
        manifest = descriptor(m.MANIFEST_TYPE, {"schemaVersion": 2, "config": config, "layers": []})
        manifest["platform"] = {"architecture": platform_arch, "os": os_name}
        index = descriptor(m.INDEX_TYPE, {"schemaVersion": 2, "manifests": [manifest]})
        self.pin["image_index_digest"] = index["digest"]
        if corrupt_index:
            blobs["blobs/" + index["digest"].replace(":", "/")] += b" "
        oci = self.root / "image.oci.tar"
        with tarfile.open(oci, "w") as archive:
            for name, blob in blobs.items():
                add(archive, name, blob)
            add(archive, "index.json", json.dumps({"schemaVersion": 2, "manifests": [index]}).encode())
        self.pin["oci_archive_sha256"] = sha(oci.read_bytes())
        return oci, manifest["digest"]

    def test_oci_full_index_digest_platform_and_commit_verified(self):
        path, manifest = self.make_oci()
        self.assertEqual(m.verify_oci(self.pin, path), manifest)
        self.pin["image_index_digest"] = "sha256:" + "0" * 64
        with self.assertRaisesRegex(m.VerificationError, "pinned production index"):
            m.verify_oci(self.pin, path)

    def test_oci_outer_checksum_alone_cannot_override_content_verified_index_platform_or_revision(self):
        for args, expected in (({"corrupt_index": True}, "descriptor content SHA-256"),
                               ({"platform_arch": "arm64"}, "exactly one Linux/amd64"),
                               ({"config_arch": "arm64"}, "does not match Linux/amd64"),
                               ({"revision": "0" * 40}, "full source commit")):
            with self.subTest(args=args):
                path, _ = self.make_oci(**args)
                with self.assertRaisesRegex(m.VerificationError, expected):
                    m.verify_oci(self.pin, path)

    def test_runner_env_uses_verified_single_full_commit(self):
        verified = self.root / "verified"
        env_out = self.root / "github-env"
        m.write_env_file(self.pin, verified, env_out)
        self.assertEqual(env_out.read_text().splitlines(), [
            f"SURREAL_BINARY={verified}", f"FORK_EXPECTED_COMMIT={self.pin['commit']}",
            "RUN_LOCAL_SURREALDB_TEST_SUBJECT_TESTS=1", "RUN_LOCAL_SURREALDB_ROW_ANALYSIS_TOOLS_TESTS=1",
        ])


if __name__ == "__main__":
    unittest.main()
