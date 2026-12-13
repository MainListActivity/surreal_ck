#!/usr/bin/env python3
"""prod-renewal 手动验收 workflow 的静态契约测试。"""
from pathlib import Path
import unittest

ROOT = Path(__file__).resolve().parents[2]
WORKFLOW = (ROOT / ".github/workflows/prod-renewal.yml").read_text(encoding="utf-8")
NEGATIVE_SPEC = (ROOT / "web/e2e/prod-renewal/items/renewal-disabled-negative.spec.ts").read_text(encoding="utf-8")
OBSERVER = (ROOT / "web/e2e/prod-renewal/helpers/observe.ts").read_text(encoding="utf-8")
PLAYWRIGHT_CONFIG = (ROOT / "web/e2e/prod-renewal/playwright.config.ts").read_text(encoding="utf-8")
FAILURE_SPEC = (ROOT / "web/e2e/prod-renewal/items/renewal-failure-modes.spec.ts").read_text(encoding="utf-8")
SOAK_SPEC = (ROOT / "web/e2e/prod-renewal/items/renewal-soak.spec.ts").read_text(encoding="utf-8")


class ProdRenewalWorkflowTest(unittest.TestCase):
    def test_manual_only_and_armed_for_main_production(self) -> None:
        self.assertIn("workflow_dispatch:", WORKFLOW)
        self.assertNotIn("pull_request:", WORKFLOW)
        self.assertNotIn("push:", WORKFLOW)
        self.assertIn("confirm_production:", WORKFLOW)
        self.assertIn("github.ref != 'refs/heads/main' || inputs.confirm_production != true", WORKFLOW)
        self.assertIn('QA_BASE_URL: "https://l.maplayer.top"', WORKFLOW)

    def test_window_modes_are_wired_to_real_specs(self) -> None:
        for mode, spec, accel in [
            ("soak-accelerated", "items/renewal-soak", "QA_ACCEL_SOAK=1"),
            ("soak-natural", "items/renewal-soak", "QA_EXPECT_TOKEN_TTL_SECONDS=3600"),
            ("failure-modes", "items/renewal-failure-modes", "QA_ACCEL_SECONDS=120"),
            ("disabled-negative", "items/renewal-disabled-negative", "QA_ACCEL_DISABLED_SECONDS=120"),
        ]:
            self.assertIn(f'"{mode}"', WORKFLOW)
            self.assertIn(spec, WORKFLOW)
            self.assertIn(accel, WORKFLOW)
        self.assertIn("QA_RENEW_MEETING=0", WORKFLOW)
        self.assertIn("timeout-minutes: 130", WORKFLOW)
        self.assertIn("QA_EXPECT_TOKEN_TTL_SECONDS", SOAK_SPEC)
        self.assertIn("initialTokenTtlSeconds", SOAK_SPEC)
        self.assertIn("return payload.exp - payload.iat", SOAK_SPEC)
        self.assertIn("__renewalEditorNode", SOAK_SPEC)
        self.assertIn("draftRecoveryVisible", SOAK_SPEC)
        self.assertIn("续期不得销毁正在编辑的 DOM 节点", SOAK_SPEC)

    def test_credentials_are_scrubbed_and_artifact_upload_is_gated(self) -> None:
        self.assertIn("QA_LOGIN_EMAIL: ${{ secrets.QA_LOGIN_EMAIL }}", WORKFLOW)
        self.assertIn("QA_LOGIN_PASSWORD: ${{ secrets.QA_LOGIN_PASSWORD }}", WORKFLOW)
        self.assertIn("post-login-monitor.py --scrub-log", WORKFLOW)
        self.assertIn("post-login-monitor.py --stage-verify artifact-staging", WORKFLOW)
        self.assertIn("steps.scrub.outcome == 'success'", WORKFLOW)
        self.assertIn("name: prod-renewal-${{ inputs.mode }}-${{ github.run_id }}", WORKFLOW)

    def test_disabled_negative_contract(self) -> None:
        self.assertIn("enabled=false", NEGATIVE_SPEC)
        self.assertIn("authorizeAttempts", NEGATIVE_SPEC)
        self.assertIn("renewScopeAttempts", NEGATIVE_SPEC)
        self.assertIn("toBe(0)", NEGATIVE_SPEC)
        self.assertIn("不得白屏", NEGATIVE_SPEC)

    def test_evidence_contract_keeps_screenshots_in_staged_output(self) -> None:
        self.assertIn('outputDir: "../../test-results/prod-renewal"', PLAYWRIGHT_CONFIG)
        self.assertIn('"silent_callback"', OBSERVER)
        self.assertIn('"authorize_status"', OBSERVER)
        self.assertIn('frameUrl.includes("/silent-callback")', OBSERVER)
        self.assertNotIn("silent-callback.html\")) return", OBSERVER)
        self.assertIn('clearCookies({ domain: "auth.maplayer.top" })', FAILURE_SPEC)
        self.assertIn('clearCookies({ domain: "auth.maplayer.top" })', NEGATIVE_SPEC)
        self.assertIn('"**/auth.maplayer.top/**"', FAILURE_SPEC)
        self.assertIn("playwrightRequest.newContext()", FAILURE_SPEC)
        self.assertIn("maxRedirects: 0", FAILURE_SPEC)
        self.assertIn('next.pathname.startsWith("/silent-callback")', FAILURE_SPEC)
        self.assertIn("state.navEvents.some", FAILURE_SPEC)
        self.assertIn("postFailureToken200", FAILURE_SPEC)
        self.assertIn('toContain("auth.maplayer.top/login")', FAILURE_SPEC)
        self.assertIn('page.url().includes("auth.maplayer.top/login")', NEGATIVE_SPEC)


if __name__ == "__main__":
    unittest.main()
