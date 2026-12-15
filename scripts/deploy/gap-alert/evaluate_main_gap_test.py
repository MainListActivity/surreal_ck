#!/usr/bin/env python3
import importlib.util
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location("evaluate_main_gap", Path(__file__).parent / "evaluate-main-gap.py")
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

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


if __name__ == "__main__":
    unittest.main()
