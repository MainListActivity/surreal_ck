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
PROBE = PROD.replace("deploy-production", "deploy-probe-worker")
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
        for caller in [PROD, MANUAL, PROBE]:
            self.assertEqual(self.invoke({"GITHUB_EVENT_NAME": "workflow_dispatch", "GITHUB_WORKFLOW_REF": caller}), 0)
        self.assertEqual(self.invoke({"GITHUB_EVENT_NAME": "workflow_dispatch", "GITHUB_WORKFLOW_REF": MANUAL,
                                      "RELEASE_SHA": "b" * 40}), 0)

    def test_probe_only_accepts_its_exact_main_gate_sha(self):
        env = {"GITHUB_WORKFLOW_REF": PROBE}
        self.assertEqual(self.invoke(env), 0)
        self.assertEqual(self.invoke(env, target=True), 0)
        self.assertNotEqual(self.invoke(env, event={"head_sha": "b" * 40}), 0)
        self.assertNotEqual(self.invoke(env, event={"conclusion": "failure"}), 0)
        self.assertNotEqual(self.invoke(env, event={"head_repository": {"full_name": "fork/repo"}}), 0)
        self.assertNotEqual(self.invoke(env, target=True, quality={"conclusion": "cancelled"}), 0)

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
        probe = (WF / "deploy-probe-worker.yml").read_text()
        self.assertNotIn("\n  push:", probe)
        plan = probe.split("\n  plan:\n")[1].split("\n  deploy:\n")[0]
        self.assertIn("needs: release-admission", plan)
        self.assertNotIn("secrets.", plan)
        self.assertNotIn("environment:", plan)
        deployment = probe.split("\n  deploy:\n")[1]
        self.assertIn("needs: plan", deployment)
        self.assertIn("ref: ${{ needs.plan.outputs.sha }}", deployment)
        self.assertIn('head="$(gh api "repos/$GITHUB_REPOSITORY/branches/main"', deployment)
        self.assertIn("if: steps.current.outputs.deploy == 'true'", deployment)



class ProbeFingerprintPlan(unittest.TestCase):
    def invoke(self, *, head=None, event="workflow_run", prior=None, run_patch=None, files="changed", archive_patch=None):
        with tempfile.TemporaryDirectory() as temp:
            from hashlib import sha256
            tmp = Path(temp)
            result = tmp / "output"
            git = tmp / "git"
            git.write_text("#!/bin/sh\nprintf '%s' \"$FILES\"\n")
            git.chmod(0o700)
            gh = tmp / "gh"
            gh.write_text("""#!/bin/sh
case "$2" in
  */branches/main) printf "%s" "$HEAD_FIXTURE";;
  */actions/artifacts\\?*) printf "%s" "$ARTIFACTS";;
  */actions/runs/123) printf "%s" "$RUN";;
  download) printf "%s" "$ARCHIVE" > "$9/probe-release.json";;
  *) exit 1;;
esac
""")
            gh.chmod(0o700)
            run = dict(repository={"full_name": REPO}, head_repository={"full_name": REPO},
                       head_branch="main", path=".github/workflows/deploy-probe-worker.yml",
                       event="workflow_run", status="completed", conclusion="success", display_title="Deploy probe " + SHA)
            artifacts = [] if prior is None else [{"expired": False, "workflow_run": {"head_branch": "main", "id": 123}}]
            archive = dict(sha=SHA, fingerprint=sha256((prior or "").encode()).hexdigest())
            env = dict(PATH=f"{tmp}:"+os.defpath, FILES=files, HEAD_FIXTURE=head or SHA, RUN=json.dumps(run | (run_patch or {})),
                       ARTIFACTS=json.dumps({"total_count": len(artifacts), "artifacts": artifacts}),
                       ARCHIVE=json.dumps(archive | (archive_patch or {})), GITHUB_REPOSITORY=REPO,
                       RELEASE_SHA=SHA, GITHUB_EVENT_NAME=event, GITHUB_OUTPUT=str(result))
            cmd = subprocess.run(["bash", str(ROOT / "scripts/ci/probe-release-plan.sh")], env=env, capture_output=True)
            return cmd, result.read_text() if result.exists() else ""

    def test_only_current_certified_ref_and_actual_changes_launch(self):
        for options in ({}, {"prior": "older-deployed-inputs"}, {"prior":"changed", "event":"workflow_dispatch"}):
            cmd, output = self.invoke(**options)
            self.assertEqual(cmd.returncode, 0, cmd.stderr.decode())
            self.assertIn("deploy=true", output)
            self.assertIn("sha="+SHA, output)
        for options in ({"head": "b"*40}, {"prior": "changed"}):
            cmd, output = self.invoke(**options)
            self.assertEqual(cmd.returncode, 0, cmd.stderr.decode())
            self.assertEqual(output, "")

    def test_untrusted_or_invalid_receipts_fail_closed(self):
        for patch in ({"event":"pull_request"}, {"head_repository":{"full_name":"fork/repo"}},
                      {"path":".github/workflows/other.yml"}, {"conclusion":"failure"}, {"display_title":"unknown"}):
            cmd, output = self.invoke(prior="changed", run_patch=patch)
            self.assertNotEqual(cmd.returncode, 0)
            self.assertEqual(output, "")
        cmd, output = self.invoke(prior="changed", archive_patch={"fingerprint":"invalid"})
        self.assertNotEqual(cmd.returncode, 0)
        self.assertEqual(output, "")


if __name__ == "__main__":
    unittest.main()
