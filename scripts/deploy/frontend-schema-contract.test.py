#!/usr/bin/env python3
import datetime as dt
import importlib.util
import json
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

    def test_built_web_identity_and_version_must_match(self):
        target = self.target()
        valid = {"sha": self.sha, "deploymentId": self.deployment, "minimumWorkspaceSchemaVersion": 119}
        m.verify_build(target, valid, self.deployment)
        for patch in [{"sha": "c"*40}, {"deploymentId": "1234-1"}, {"minimumWorkspaceSchemaVersion": 118},
                      {"minimumWorkspaceSchemaVersion": None}, {"minimumWorkspaceSchemaVersion": "119"}]:
            with self.subTest(patch=patch), self.assertRaises(m.Refused):
                m.verify_build(target, {**valid, **patch}, self.deployment)


if __name__ == "__main__":
    unittest.main()
