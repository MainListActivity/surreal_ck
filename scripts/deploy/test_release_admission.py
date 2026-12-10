"""Offline synthetic negatives: exercise the actual credential-free admission shell."""
import json
import os
import subprocess
import tempfile
import textwrap
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
WF = ROOT / ".github/workflows"
SCRIPT = (WF / "release-admission.yml").read_text()
RUNS = [textwrap.dedent(chunk.split("\n\n", 1)[0]) for chunk in SCRIPT.split("        run: |\n")[1:]]
REPO = "MainListActivity/surreal_ck"
SHA = "a" * 40
PROD = REPO + "/.github/workflows/deploy-production.yml@refs/heads/main"
MANUAL = PROD.replace("deploy-production", "deploy-origin-manual")
EVENT = dict(event="push", head_branch="main", head_repository={"full_name": REPO},
             head_sha=SHA, path=".github/workflows/quality-gate.yml", conclusion="success", status="completed")


class Admission(unittest.TestCase):
    def invoke(self, env=None, event=None, quality=None, *, target=False, relation="identical"):
        with tempfile.TemporaryDirectory() as t:
            tmp = Path(t)
            payload = tmp / "event"
            payload.write_text(json.dumps({"workflow_run": EVENT | (event or {})}))
            gh = tmp / "gh"
            gh.write_text("""#!/bin/sh
case "$2" in
  */compare/*) case "$2" in */compare/main...*) printf identical;; *) printf "%s" "$RELATION";; esac;;
  */check-runs) printf true;;
  */actions/workflows/quality-gate.yml/runs?*) printf '%s' "$FIXTURE";;
  *) exit 1;;
esac
""")
            gh.chmod(0o700)
            variables = dict(PATH=t + ":" + os.defpath, GITHUB_REF="refs/heads/main",
                             GITHUB_WORKFLOW_REF=PROD, GITHUB_EVENT_NAME="workflow_run", GITHUB_EVENT_PATH=str(payload),
                             GITHUB_REPOSITORY=REPO, GITHUB_SHA=SHA, RELEASE_SHA=SHA,
                             FIXTURE=json.dumps({"workflow_runs": [EVENT | (quality or {})]}), RELATION=relation)
            return subprocess.run(["bash", "-c", RUNS[int(target)]], cwd=ROOT, env=variables | (env or {}),
                                  capture_output=True, check=False).returncode

    def test_accepted_sources(self):
        self.assertEqual(self.invoke(), 0)
        for caller in [PROD, MANUAL]:
            self.assertEqual(self.invoke({"GITHUB_EVENT_NAME": "workflow_dispatch", "GITHUB_WORKFLOW_REF": caller}), 0)
        self.assertEqual(self.invoke({"GITHUB_EVENT_NAME": "workflow_dispatch", "GITHUB_WORKFLOW_REF": MANUAL,
                                      "RELEASE_SHA": "b" * 40}), 0)

    def test_rejected_sources(self):
        for changes in [{"GITHUB_REF":"refs/heads/Main"}, {"GITHUB_REF":"refs/tags/main"},
                        {"GITHUB_WORKFLOW_REF":PROD.replace("deploy-production", "unlisted")},
                        {"GITHUB_REPOSITORY":"fork/surreal_ck"}, {"GITHUB_EVENT_NAME":"pull_request"},
                        {"GITHUB_EVENT_NAME":"workflow_dispatch","RELEASE_SHA":"b"*40}]:
            with self.subTest(changes=changes):
                self.assertNotEqual(self.invoke(changes), 0)
        for changes in [{"event":"pull_request"}, {"head_branch":"feature"}, {"head_repository":{"full_name":"fork/repo"}},
                        {"head_sha":"invalid"}, {"conclusion":"failure"}, {"path":".github/workflows/other.yml"}]:
            with self.subTest(changes=changes):
                self.assertNotEqual(self.invoke(event=changes), 0)

    def test_exact_quality(self):
        self.assertEqual(self.invoke(target=True), 0)
        self.assertNotEqual(self.invoke(event={"head_sha": "b" * 40}, target=True, relation="diverged"), 0)
        self.assertEqual(self.invoke(event={"head_sha": "b" * 40}, target=True, relation="ahead"), 0)
        for changes in [{"status":"in_progress"}, {"conclusion":"skipped"}, {"head_sha":"b"*40},
                        {"head_repository":{"full_name":"fork/repo"}},{"path":".github/workflows/other.yml"},
                        {"event":"pull_request"},{"head_branch":"feature"}]:
            with self.subTest(changes=changes):
                self.assertNotEqual(self.invoke(quality=changes, target=True), 0)

    def test_no_privilege_before_verify(self):
        self.assertNotIn("secrets.", SCRIPT)
        self.assertNotIn("environment:", SCRIPT)
        for name,job in [("deploy-production","server-config-contract"),("deploy-origin","origin")]:
            wf = (WF / (name + ".yml")).read_text()
            section = wf.split("\n  " + job + ":\n")[1].split("\n\n")[0]
            self.assertRegex(section, r"needs: [^\n]*release-admission")
            self.assertIn("uses: ./.github/workflows/release-admission.yml", wf)
        prod = (WF / "deploy-production.yml").read_text()
        resolve = prod.split("\n  resolve-release:\n")[1].split("\n  release-admission:")[0]
        self.assertNotIn("environment:", resolve)
        self.assertNotIn("secrets.", resolve)
        self.assertEqual(prod.count("needs.resolve-release.outputs.release_sha"), 4)


if __name__ == "__main__":
    unittest.main()
