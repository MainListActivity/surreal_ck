#!/usr/bin/env python3
import unittest
from pathlib import Path

WORKFLOW = (Path(__file__).parents[3] / ".github/workflows/deploy-gap-alert.yml").read_text(encoding="utf-8")


class DeployGapWorkflowTest(unittest.TestCase):
    def test_gap_truth_comes_from_current_main_and_live_origin_release(self):
        self.assertIn("https://l.maplayer.top/health", WORKFLOW)
        self.assertIn("x-origin-release:", WORKFLOW)
        self.assertIn("branches/main", WORKFLOW)
        self.assertIn("compare/$main_head...$release_sha", WORKFLOW)
        self.assertIn("compare/$release_sha...$main_head", WORKFLOW)
        self.assertIn("--compare-files-json", WORKFLOW)
        self.assertIn("main 新提交 ${WAIT_MINUTES} 分钟未上线", WORKFLOW)

    def test_cancelled_or_skipped_is_not_treated_as_deploy_failure(self):
        evaluator = (Path(__file__).parent / "evaluate-main-gap.py").read_text(encoding="utf-8")
        self.assertIn('run.get("conclusion") != "failure"', evaluator)
        self.assertIn('CLEAR_COMPARE_STATUSES = {"identical", "ahead"}', evaluator)

    def test_real_deploy_failure_has_separate_immediate_job_and_release_key_path(self):
        self.assertIn("workflows: [Deploy production]", WORKFLOW)
        self.assertIn("github.event.workflow_run.path == '.github/workflows/deploy-production.yml'", WORKFLOW)
        self.assertIn("github.event.workflow_run.conclusion == 'failure'", WORKFLOW)
        self.assertIn("--release '$FAILED_RUN' '$FAILED_SHA'", WORKFLOW)
        self.assertNotIn("--release '$GITHUB_RUN_ID' '$GATE_SHA'", WORKFLOW)

    def test_gap_watcher_starts_on_every_main_push_so_wait_window_is_not_compressed(self):
        self.assertIn("push:\n    branches: [main]", WORKFLOW)
        self.assertIn("github.event_name == 'workflow_dispatch' || github.event_name == 'push'", WORKFLOW)
        self.assertNotIn("github.event.workflow_run.path == '.github/workflows/quality-gate.yml'", WORKFLOW)

    def test_gap_watcher_can_clear_early_but_must_wait_for_alert_window(self):
        self.assertIn("while true; do", WORKFLOW)
        self.assertIn('if [[ "$decision" == "clear" || "$decision" == "deploy-failure" ]]; then', WORKFLOW)
        self.assertIn("deadline=$(( $(date +%s) + WAIT_MINUTES * 60 ))", WORKFLOW)
        self.assertNotIn('sleep "$(( WAIT_MINUTES * 60 ))"', WORKFLOW)

    def test_gap_watcher_uses_full_checkout_so_tests_do_not_depend_on_sparse_paths(self):
        self.assertNotIn("sparse-checkout:", WORKFLOW)


if __name__ == "__main__":
    unittest.main()
