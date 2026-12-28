#!/usr/bin/env python3
import datetime as dt
import importlib.util
import json
import os
import subprocess
import tempfile
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location("contract", Path(__file__).with_name("frontend-schema-contract.py"))
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)


class ContractTest(unittest.TestCase):
    sha = "a" * 40
    deployment = "1234-2"
    now = dt.datetime(2026, 12, 28, 15, 0, tzinfo=dt.timezone.utc)

    def target(self, minimum=119):
        return m.contract_for(self.sha, json.dumps({"formatVersion": 1, "minimumWorkspaceSchemaVersion": minimum}))

    def receipt(self, minimum=119, observed=119):
        return {
            "format": "workspace-frontend-readiness-v1", "targetSha": self.sha, "deploymentId": self.deployment,
            "generatedAt": "2026-12-28T14:50:00.000Z", "minimumSchemaVersion": minimum,
            "stable": True, "pass": True, "inventoryDigest": "b" * 64,
            "counts": {"workspaces": 2, "reserves": 1, "checked": 3, "paused": 1, "blocked": 0,
                       "ignoredUnregistered": 4, "minimumObserved": observed, "maximumObserved": observed},
            "issues": {key: 0 for key in m.ISSUES},
        }

    def test_exact_verified_old_target_does_not_require_database_receipt(self):
        sha = next(iter(m.LEGACY_RELEASES))
        old = m.contract_for(sha, None)
        self.assertEqual(old["minimumSchemaVersion"], 118)
        self.assertFalse(old["requireReadback"])
        m.verify_receipt(old, None, self.deployment, self.now)
        m.verify_build(old, {"sha": sha, "deploymentId": self.deployment}, self.deployment)
        with self.assertRaises(m.Refused):
            m.contract_for(self.sha, None)
        with self.assertRaises(m.Refused):
            m.contract_for(sha, b"bad declaration")

    def test_current_or_future_declared_target_requires_its_actual_minimum(self):
        for minimum in (119, 120, 121):
            target = self.target(minimum)
            self.assertTrue(target["requireReadback"])
            m.verify_receipt(target, self.receipt(minimum, minimum), self.deployment, self.now)
            with self.assertRaises(m.Refused):
                m.verify_receipt(target, self.receipt(minimum, minimum - 1), self.deployment, self.now)
            with self.assertRaises(m.Refused):
                m.verify_receipt(target, None, self.deployment, self.now)

    def test_no_arbitrary_lower_or_malformed_declaration(self):
        for value in [118, 0, -1, True, "119", 119.5]:
            with self.subTest(value=value), self.assertRaises(m.Refused):
                m.contract_for(self.sha, json.dumps({"formatVersion": 1, "minimumWorkspaceSchemaVersion": value}))
        for raw in [b"null", b'{"formatVersion":1}', b'{"formatVersion":1,"minimumWorkspaceSchemaVersion":119,"ignore":true}',
                    b'{"formatVersion":1,"minimumWorkspaceSchemaVersion":118,"minimumWorkspaceSchemaVersion":119}']:
            with self.subTest(raw=raw), self.assertRaises(m.Refused):
                m.contract_for(self.sha, raw)

    def test_receipt_identity_freshness_and_complete_result(self):
        target = self.target()
        m.verify_receipt(target, self.receipt(), self.deployment, self.now)
        for patch in [{"targetSha": "c" * 40}, {"deploymentId": "1234-1"}, {"minimumSchemaVersion": 120}, {"pass": False},
                      {"stable": False}, {"generatedAt": "2026-12-28T14:29:59Z"}, {"generatedAt": "2026-12-28T15:00:01Z"},
                      {"inventoryDigest": ""}, {"counts": {}}, {"issues": {}}, {"extra": "unexpected"}]:
            with self.subTest(patch=patch), self.assertRaises(m.Refused):
                m.verify_receipt(target, {**self.receipt(), **patch}, self.deployment, self.now)
        for field, value in [("checked", 2), ("blocked", 1), ("paused", 3), ("minimumObserved", None), ("minimumObserved", 118)]:
            receipt = self.receipt()
            receipt["counts"][field] = value
            with self.subTest(field=field), self.assertRaises(m.Refused):
                m.verify_receipt(target, receipt, self.deployment, self.now)
        receipt = self.receipt()
        receipt["issues"]["read-failed"] = 1
        with self.assertRaises(m.Refused):
            m.verify_receipt(target, receipt, self.deployment, self.now)

    def test_empty_inventory_is_valid_only_when_explicitly_complete(self):
        target = self.target()
        receipt = self.receipt()
        receipt["counts"] = {"workspaces": 0, "reserves": 0, "checked": 0, "paused": 0, "blocked": 0,
                             "ignoredUnregistered": 5, "minimumObserved": None, "maximumObserved": None}
        m.verify_receipt(target, receipt, self.deployment, self.now)
        receipt["stable"] = False
        with self.assertRaises(m.Refused):
            m.verify_receipt(target, receipt, self.deployment, self.now)

    def test_failed_diagnostic_only_projects_exact_attempt_numeric_counts(self):
        target = self.target()
        receipt = self.receipt()
        receipt["pass"] = False
        receipt["counts"]["blocked"] = 1
        receipt["counts"]["paused"] = 1
        receipt["issues"]["below-minimum"] = 1
        self.assertEqual(m.public_diagnostic_summary(target, receipt, self.deployment),
                         {"counts": receipt["counts"], "issues": receipt["issues"]})
        with self.assertRaises(m.Refused):
            m.verify_receipt(target, receipt, self.deployment, self.now)
        with self.assertRaises(m.Refused):
            m.public_diagnostic_summary(target, receipt, "1234-1")
        receipt["counts"]["blocked"] = "not a number"
        with self.assertRaises(m.Refused):
            m.public_diagnostic_summary(target, receipt, self.deployment)

    def test_built_web_identity_and_version_must_match(self):
        target = self.target()
        valid = {"sha": self.sha, "deploymentId": self.deployment, "minimumWorkspaceSchemaVersion": 119}
        m.verify_build(target, valid, self.deployment)
        for patch in [{"sha": "c"*40}, {"deploymentId": "1234-1"}, {"minimumWorkspaceSchemaVersion": 118},
                      {"minimumWorkspaceSchemaVersion": None}, {"minimumWorkspaceSchemaVersion": "119"}]:
            with self.subTest(patch=patch), self.assertRaises(m.Refused):
                m.verify_build(target, {**valid, **patch}, self.deployment)


class PublishedArtifactTest(unittest.TestCase):
    def invoke(self, runtime, minimum):
        # The actual shell verifier is exercised with deterministic local
        # transport and no networking; retries do not wait in the fixture.
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            (folder / "curl").write_text('#!/bin/sh\nprintf "%s" "$FIXTURE_RUNTIME"\n')
            (folder / "sleep").write_text("#!/bin/sh\nexit 0\n")
            for name in ("curl", "sleep"):
                (folder / name).chmod(0o700)
            env = {**os.environ, "PATH": str(folder) + os.pathsep + os.environ["PATH"],
                   "FIXTURE_RUNTIME": json.dumps(runtime), "RELEASE_SHA": ContractTest.sha,
                   "EXPECTED_DEPLOYMENT_ID": ContractTest.deployment,
                   "EXPECTED_WEB_SCHEMA_MINIMUM": str(minimum)}
            return subprocess.run(["bash", str(Path(__file__).with_name("verify-pages-release.sh"))],
                                  env=env, capture_output=True, text=True).returncode

    def test_actual_public_runtime_minimum_and_deployment(self):
        base = {"sha": ContractTest.sha, "deploymentId": ContractTest.deployment}
        self.assertEqual(self.invoke({**base, "minimumWorkspaceSchemaVersion": 119}, 119), 0)
        self.assertEqual(self.invoke(base, 118), 0)
        self.assertNotEqual(self.invoke(base, 119), 0)
        self.assertNotEqual(self.invoke({**base, "minimumWorkspaceSchemaVersion": 118}, 118), 0)
        self.assertNotEqual(self.invoke({**base, "minimumWorkspaceSchemaVersion": "119"}, 119), 0)
        self.assertNotEqual(self.invoke({**base, "minimumWorkspaceSchemaVersion": 119, "deploymentId": "1234-1"}, 119), 0)
        self.assertNotEqual(self.invoke({**base, "minimumWorkspaceSchemaVersion": 117}, 117), 0)


class WorkflowContractTest(unittest.TestCase):
    workflow = Path(__file__).resolve().parents[2] / ".github/workflows"

    def test_only_release_callers_can_request_protected_readback(self):
        text = (self.workflow / "frontend-schema-release.yml").read_text()
        contract, readback = text.split("\n  readback:\n", 1)
        self.assertIn("workflow_call:", text)
        self.assertNotIn("\n  pull_request:", text)
        self.assertNotIn("\n  workflow_dispatch:", text)
        self.assertIn("github.ref == 'refs/heads/main'", contract)
        self.assertIn("deploy-production.yml@refs/heads/main", contract)
        self.assertIn("release-frontend-recovery.yml@refs/heads/main", contract)
        self.assertIn("github.event.workflow_run.head_repository.full_name == github.repository", contract)
        self.assertIn("github.event.workflow_run.conclusion == 'success'", contract)
        self.assertIn("github.event.workflow_run.event == 'push'", contract)
        self.assertIn('git merge-base --is-ancestor "$RELEASE_SHA" origin/main', contract)
        self.assertNotIn("environment:", contract)
        self.assertNotIn("secrets.", contract)
        self.assertIn("needs: contract", readback)
        self.assertIn("needs.contract.outputs.require_readback == 'true'", readback)
        self.assertIn("environment:\n      name: production", readback)
        self.assertIn("workspace-frontend-readiness-cli.ts", readback)
        self.assertIn("verify --repo .", readback)
        self.assertIn("jq -c '.counts'", readback)
        self.assertNotIn("secrets.CLOUDFLARE", readback)
        self.assertNotIn("deploy-origin.yml", readback)
        self.assertNotIn("systemctl", readback)

    def test_both_publish_paths_require_same_run_actual_target(self):
        for filename in ("deploy-production.yml", "release-frontend-recovery.yml"):
            with self.subTest(filename=filename):
                text = (self.workflow / filename).read_text()
                call = text.split("\n  frontend-schema:\n", 1)[1].split("\n  deploy:\n", 1)[0]
                publish = text.split("\n  deploy:\n", 1)[1]
                self.assertIn("uses: ./.github/workflows/frontend-schema-release.yml", call)
                self.assertRegex(publish, r"needs: \[.*frontend-schema\]")
                self.assertNotIn("secrets.ORIGIN_SSH_KEY", publish)
                self.assertNotIn("secrets.SSH_KEY", publish)
                self.assertNotIn("ORIGIN_KNOWN_HOSTS", publish)
                self.assertIn("SCHEMA_RECEIPT: ${{ needs.frontend-schema.outputs.receipt }}", publish)
                self.assertIn("DEPLOYMENT_ID: ${{ github.run_id }}-${{ github.run_attempt }}", publish)
                self.assertIn("verify-build --repo . --sha", publish)
                self.assertIn("verify --repo . --sha", publish)
                self.assertIn('= "$SCHEMA_READBACK_REQUIRED"', publish)
                self.assertIn('= "$SCHEMA_MINIMUM"', publish)
                self.assertLess(publish.index("Verify declared schema and fresh machine readback"),
                                publish.index("Deploy Hono edge proxy"))
                self.assertLess(publish.index("Recheck machine readback freshness"),
                                publish.index("Deploy application"))
                self.assertIn("verify-pages-release.sh", publish)
                self.assertIn("EXPECTED_WEB_SCHEMA_MINIMUM:", publish)
                if filename.startswith("release-"):
                    self.assertIn("needs: validate", call)
                    self.assertIn("!inputs.dry_run", call)
                    self.assertIn("Refuse reruns", publish)
                    self.assertLess(publish.index("Re-verify origin evidence and origin health"), publish.index("Verify declared schema and fresh machine readback"))
                else:
                    self.assertIn("needs: [resolve-release, origin]", call)


if __name__ == "__main__":
    unittest.main()
