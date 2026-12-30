#!/usr/bin/env python3
import importlib.util
import io
import tarfile
import tempfile
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location("evaluate_main_gap", Path(__file__).parent / "evaluate-main-gap.py")
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

fp_spec = importlib.util.spec_from_file_location(
    "origin_runtime_fingerprint", Path(__file__).parents[1] / "origin-runtime-fingerprint.py")
fp = importlib.util.module_from_spec(fp_spec)
fp_spec.loader.exec_module(fp)

OLD = "0" * 40
CANCELLED = "1" * 40
SUCCESSOR = "2" * 40
NEWER = "3" * 40
GATE_AT = "2026-12-15T13:00:00Z"


def evaluate(**overrides):
    args = {
        "main_head": SUCCESSOR,
        "release_sha": SUCCESSOR,
        "compare_status": "identical",
        "compare_files": None,
        "deploy_runs": [],
        "gate_at": GATE_AT,
        "watcher_run": "995",
        "wait_minutes": 90,
    }
    args.update(overrides)
    return module.evaluate(**args)


def run(run_id, sha, conclusion, updated="2026-12-15T13:30:00Z"):
    return {
        "id": run_id,
        "head_sha": sha,
        "conclusion": conclusion,
        "created_at": "2026-12-15T13:10:00Z",
        "updated_at": updated,
    }


class EvaluateMainGapTest(unittest.TestCase):
    def test_cancelled_chain_covered_by_successor_is_clear(self):
        result = evaluate(
            main_head=SUCCESSOR,
            release_sha=SUCCESSOR,
            compare_status="identical",
            deploy_runs=[
                run(101, CANCELLED, "skipped"),
                run(102, SUCCESSOR, "success"),
            ],
        )
        self.assertEqual(result["decision"], "clear")
        self.assertEqual(result["alert_kind"], "none")

    def test_release_descendant_of_main_head_is_clear(self):
        result = evaluate(main_head=SUCCESSOR, release_sha=NEWER, compare_status="ahead")
        self.assertEqual(result["decision"], "clear")

    def test_failed_successor_quality_chain_stays_offline_and_alerts_main_gap(self):
        result = evaluate(
            main_head=NEWER,
            release_sha=OLD,
            compare_status="behind",
            deploy_runs=[run(101, CANCELLED, "skipped"), run(102, SUCCESSOR, "skipped")],
        )
        self.assertEqual(result["decision"], "main-gap")
        self.assertEqual(result["alert_kind"], "main-gap")
        self.assertEqual(result["alert_sha"], NEWER)
        self.assertEqual(result["alert_run"], "995")

    def test_runtime_equivalent_release_lag_is_clear(self):
        result = evaluate(
            main_head=NEWER,
            release_sha=OLD,
            compare_status="behind",
            compare_files=[".github/workflows/deploy-gap-alert.yml", "scripts/deploy/gap-alert/evaluate-main-gap.py"],
        )
        self.assertEqual(result["decision"], "clear")
        self.assertEqual(result["alert_kind"], "none")

    def test_runtime_affecting_release_lag_still_alerts(self):
        for path in ("server/src/app.ts", "shared/sql/system/001.surql", "package.json", "scripts/deploy/origin-runtime-fingerprint.py"):
            result = evaluate(
                main_head=NEWER,
                release_sha=OLD,
                compare_status="behind",
                compare_files=["docs/readme.md", path],
            )
            self.assertEqual(result["decision"], "main-gap", path)

    def test_runtime_equivalence_requires_complete_compare_file_list(self):
        result = evaluate(
            main_head=NEWER,
            release_sha=OLD,
            compare_status="behind",
            compare_files=[f"docs/{index}.md" for index in range(300)],
        )
        self.assertEqual(result["decision"], "main-gap")

    def test_real_deploy_failure_alerts_on_the_failed_deploy_key_path(self):
        result = evaluate(
            main_head=NEWER,
            release_sha=OLD,
            compare_status="behind",
            deploy_runs=[run(103, SUCCESSOR, "failure")],
        )
        self.assertEqual(result["decision"], "deploy-failure")
        self.assertEqual(result["alert_kind"], "release")
        self.assertEqual(result["alert_run"], "103")
        self.assertEqual(result["alert_sha"], SUCCESSOR)

    def test_failure_before_watch_window_is_not_reused(self):
        result = evaluate(
            main_head=NEWER,
            release_sha=OLD,
            compare_status="behind",
            deploy_runs=[run(103, SUCCESSOR, "failure", updated="2026-12-15T12:59:59Z")],
        )
        self.assertEqual(result["decision"], "main-gap")

    def test_cancelled_is_not_a_real_deploy_failure(self):
        result = evaluate(
            main_head=NEWER,
            release_sha=OLD,
            compare_status="behind",
            deploy_runs=[run(103, SUCCESSOR, "cancelled")],
        )
        self.assertEqual(result["decision"], "main-gap")

    def test_unknown_or_malformed_release_is_not_clear(self):
        for release, status in (("", "unavailable"), ("not-a-sha", "identical")):
            result = evaluate(release_sha=release, compare_status=status)
            self.assertEqual(result["decision"], "main-gap")


class OriginRuntimeFingerprintTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.directory = Path(tmp.name)
        self.files = {
            "server/src/app.ts": b"server",
            "shared/sql/system/001.surql": b"migration",
            "pnpm-lock.yaml": b"lock",
            "server/package.json": b"dependency",
            "server/config/live.json": b"configuration",
            "server/src/deploy/origin-release-fixtures.ts": b"unclassified",
            "server/test/unclassified-config.json": b"unclassified config",
            "server/test/unclassified-source.ts": b"unclassified source",
            "patches/dependency.patch": b"patch",
            "scripts/deploy/origin-runtime-fingerprint.py": b"algorithm",
        }
        self.test_paths = [
            "server/src/db/memory-surreal-fork-diagnostics.test.ts",
            "server/src/db/surreal-4-upgrade.integration.test.ts",
            "server/src/meeting/roster.integration.test.ts",
            "server/src/test-kit/service.integration.test.ts",
            "server/test/memory-surreal-fork.ts",
            "server/test/astra1-daily-media-browser.ts",
            "server/test/claims-intent-memory.ts",
            "server/test/claims-portal-browser-fixture.ts",
            "server/test/d50-backup-restore-acceptance.py",
            "server/test/d50-vault-fixture.ts",
            "server/test/define-reader-fixture.ts",
            "server/test/delivery-crash-worker.ts",
            "server/test/entitlement-recovery-store.ts",
            "server/test/fake-temporary-grant-store.ts",
            "server/test/fixtures/claims-attachment-crash-worker.ts",
            "server/test/fixtures/root-query-child.ts",
            "server/test/paddle-checkout-102-matrix.ts",
            "server/test/paddle-event-queue-fixture.ts",
            "server/test/setup-env.ts",
            "server/test/websocket-probe.ts",
            "shared/sql/workspace-template/index.test.ts",
            "deployer/src/example.test.ts",
        ]

    def fingerprint(self, files, env=b"", version="1.3.11"):
        archive = self.directory / "release.tar.gz"
        env_path = self.directory / "env"
        env_path.write_bytes(env)
        with tarfile.open(archive, "w:gz") as out:
            for path, value in files.items():
                entry = tarfile.TarInfo(path)
                entry.size = len(value)
                out.addfile(entry, io.BytesIO(value))
        return fp.fingerprint_archive(str(archive), str(env_path), version)

    def test_runtime_version_is_required_and_part_of_identity(self):
        self.assertNotEqual(self.fingerprint(self.files), self.fingerprint(self.files, version="1.4.5"))
        for value in ("", "unknown", "1.4.5\nwarning"):
            with self.assertRaises(SystemExit):
                self.fingerprint(self.files, version=value)

    def test_test_only_add_modify_remove_does_not_change_runtime_fingerprint_or_gap(self):
        before = self.fingerprint(self.files)
        for path in self.test_paths:
            with self.subTest(path=path):
                self.assertEqual(self.fingerprint(dict(self.files, **{path: b"new"})), before)
                self.assertEqual(self.fingerprint(dict(self.files, **{path: b"changed"})), before)
                self.assertEqual(self.fingerprint(self.files), before)
                self.assertEqual(module.runtime_affecting_files([path]), [])
        result = evaluate(main_head=NEWER, release_sha=OLD, compare_status="behind",
                          compare_files=self.test_paths)
        self.assertEqual(result["decision"], "clear")

    def test_runtime_and_uncertain_files_add_modify_remove_are_detected(self):
        before = self.fingerprint(self.files)
        for path in self.files:
            with self.subTest(path=path):
                removed = {key: value for key, value in self.files.items() if key != path}
                self.assertNotEqual(self.fingerprint(removed), before)
                self.assertNotEqual(self.fingerprint(dict(self.files, **{path: b"different"})), before)
                self.assertEqual(module.runtime_affecting_files([path]), [path])
        self.assertNotEqual(self.fingerprint(self.files, b"config=changed"), before)

    def test_independent_path_classifiers_agree_and_leave_uncertain_files_in_scope(self):
        paths = [*self.files, *self.test_paths, "server/test/unknown-fixture.ts",
                 "server/src/unknown.fixture.ts", "patches/unknown.test.ts",
                 "server/runtime-release.json", "web/src/app.ts"]
        for path in paths:
            with self.subTest(path=path):
                self.assertEqual(bool(module.runtime_affecting_files([path])), fp.included(path))
        for path in ("server/test/unknown-fixture.ts", "server/src/unknown.fixture.ts", "patches/unknown.test.ts"):
            self.assertTrue(fp.included(path))


if __name__ == "__main__":
    unittest.main()
