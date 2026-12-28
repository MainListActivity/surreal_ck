import contextlib
import copy
import datetime as dt
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent


def load(name, file):
    spec = importlib.util.spec_from_file_location(name, HERE / file)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


check, generate = load("check", "sck-host-files-check.py"), load("generate", "generate.py")
NOW = dt.datetime(2026, 12, 25, 3, 50, tzinfo=dt.timezone.utc)
DAY = dt.timedelta(days=1)
NEW, OLD, OLDER, ODD = "1" * 64, "2" * 64, "3" * 64, "4" * 64
TOOL, UNIT, EXTRA, EXTRA_UNIT = ("/usr/local/sbin/sck-tool", "/etc/systemd/system/sck-tool@.service",
                                 "/usr/local/sbin/sck-extra", "/etc/systemd/system/sck-extra.service.d/10-x.conf")


def entry(path, group, mode="0755"):
    return {"path": path, "mode": mode, "sha256": NEW, "source": "x", "group": group, "depends": [], "previous": [
        {"sha256": OLD, "commit": "a" * 40, "date": "2026-12-09"}, {"sha256": OLDER, "commit": "b" * 40, "date": "2026-12-01"}]}


MANIFEST = {"version": 1, "optional": {"可选": "尚未配置"}, "files": [
    entry(TOOL, "必装"), entry(UNIT, "必装", "0644"), entry(EXTRA, "可选"), entry(EXTRA_UNIT, "可选", "0644")]}
CURRENT = {TOOL: (NEW, "0755", True), UNIT: (NEW, "0644", True)}


class CheckTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.manifest = self.root / "manifest.json"
        self.manifest.write_text(json.dumps(MANIFEST))
        self.sent = []

    def statuses(self, host, exceptions=None):
        return {p: (s, n) for p, s, n in check.compare(MANIFEST, exceptions or {}, host.get)}

    def run_main(self, host, now=NOW, patrol=True, send=None, manifest=None):
        out, err = io.StringIO(), io.StringIO()
        args = ["--manifest", str(manifest or self.manifest), "--exceptions", str(self.root / "exceptions.json"),
                "--state-dir", str(self.root / "state"), *(["--patrol"] if patrol else [])]
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = check.main(args, now=now, read=host.get, sender=send or self.sent.append)
        return code, out.getvalue(), err.getvalue()

    def test_each_status(self):
        base = self.statuses(CURRENT)
        self.assertEqual([base[p][0] for p in (TOOL, UNIT, EXTRA)], [check.OK, check.OK, check.DISABLED])
        self.assertEqual(base[EXTRA][1], "尚未配置")
        self.assertEqual(self.statuses({**CURRENT, TOOL: (OLDER, "0755", True)})[TOOL],
                         (check.BEHIND, "来自 bbbbbbbb（2026-12-01），落后 2 个版本"))
        self.assertEqual(self.statuses({**CURRENT, TOOL: (ODD, "0755", True)})[TOOL][0], check.UNKNOWN)
        self.assertEqual(self.statuses({**CURRENT, TOOL: ("", None, False)})[TOOL], (check.UNKNOWN, "不是普通文件"))
        self.assertEqual(self.statuses({UNIT: CURRENT[UNIT]})[TOOL][0], check.MISSING)
        self.assertEqual(self.statuses({**CURRENT, TOOL: (NEW, "0777", True)})[TOOL][0], check.MODE)
        self.assertEqual(self.statuses({**CURRENT, TOOL: (NEW, "0755", False)})[TOOL][0], check.MODE)

    def test_partly_installed_optional_group_is_missing_not_disabled(self):
        result = self.statuses({**CURRENT, EXTRA: (NEW, "0755", True)})
        self.assertEqual((result[EXTRA][0], result[EXTRA_UNIT][0]), (check.OK, check.MISSING))

    def test_exception_covers_only_the_stated_content_until_its_date(self):
        path = self.root / "exceptions.json"
        path.write_text(json.dumps([
            {"path": TOOL, "sha256": OLD, "reason": "等维护窗口", "until": "2026-12-26"},
            {"path": UNIT, "sha256": "missing", "reason": "不使用", "until": "2026-12-26"}]))
        active = check.load_exceptions(path, NOW.date())
        result = self.statuses({TOOL: (OLD, "0755", True)}, active)
        self.assertEqual((result[TOOL][0], result[UNIT][0]), (check.EXPLAINED, check.EXPLAINED))
        self.assertIn("等维护窗口", result[TOOL][1])
        self.assertEqual(self.statuses({**CURRENT, TOOL: (OLDER, "0755", True)}, active)[TOOL][0], check.BEHIND)
        self.assertEqual(check.load_exceptions(path, NOW.date() + 2 * DAY), {})
        for bad in ('{"path": 1}', '[{"path": "%s", "sha256": "missing", "reason": " ", "until": "2026-12-26"}]' % TOOL, "x"):
            path.write_text(bad)
            with self.assertRaises(check.Unavailable):
                check.load_exceptions(path, NOW.date())

    def test_unknown_alerts_at_once_and_behind_only_after_a_day(self):
        behind = {**CURRENT, TOOL: (OLD, "0755", True)}
        self.assertEqual(self.run_main(behind)[0], 0)
        self.assertEqual(self.sent, [])
        self.run_main(behind, NOW + DAY - dt.timedelta(minutes=2))
        self.assertEqual([a["severity"] for a in self.sent], ["warning"])
        self.assertIn("落后 1", self.sent[0]["title"])
        self.assertIn("sck-tool", self.sent[0]["title"])
        self.run_main({**CURRENT, TOOL: (ODD, "0755", True)}, NOW + 2 * DAY)
        self.assertEqual(self.sent[-1]["severity"], "critical")

    def test_same_alert_repeats_weekly_and_recovers_once(self):
        unknown = {**CURRENT, TOOL: (ODD, "0755", True)}
        for day in range(8):
            self.run_main(unknown, NOW + day * DAY)
        self.assertEqual(len(self.sent), 2)
        self.run_main(CURRENT, NOW + 8 * DAY)
        self.run_main(CURRENT, NOW + 9 * DAY)
        self.assertEqual([a["severity"] for a in self.sent], ["critical", "critical", "info"])

    def test_returning_to_current_restarts_the_clock(self):
        behind = {**CURRENT, TOOL: (OLD, "0755", True)}
        for day, host in enumerate((behind, CURRENT, behind)):
            self.run_main(host, NOW + day * DAY)
        self.assertEqual(self.sent, [])

    def test_failed_delivery_is_reported_and_retried(self):
        unknown = {**CURRENT, TOOL: (ODD, "0755", True)}

        def refuse(_alert):
            raise RuntimeError("secret-detail")
        code, _, err = self.run_main(unknown, send=refuse)
        self.assertEqual(code, 1)
        self.assertNotIn("secret-detail", err)
        self.assertEqual(self.run_main(unknown, NOW + DAY)[0], 0)
        self.assertEqual(len(self.sent), 1)

    def test_unavailable_manifest_keeps_the_clock_and_alerts_after_a_day(self):
        behind = {**CURRENT, TOOL: (OLD, "0755", True)}
        self.run_main(behind)
        broken = self.root / "absent.json"
        self.assertEqual(self.run_main(behind, NOW + DAY / 2, manifest=broken)[0], 0)
        self.assertEqual(self.sent, [])
        self.run_main(behind, NOW + DAY * 1.5, manifest=broken)
        self.assertIn("未能进行", self.sent[0]["title"])
        self.run_main(behind, NOW + 2 * DAY)
        self.assertIn("落后 1", self.sent[1]["title"])

    def test_manual_run_writes_and_sends_nothing(self):
        self.assertEqual(self.run_main(CURRENT, patrol=False)[0], 0)
        code, out, _ = self.run_main({**CURRENT, TOOL: (ODD, "0755", True)}, patrol=False)
        self.assertEqual(code, 3)
        self.assertTrue(out.startswith(f"内容未知  {TOOL}"))
        self.assertEqual(self.run_main(CURRENT, patrol=False, manifest=self.root / "absent")[0], 2)
        self.assertEqual((self.sent, (self.root / "state").exists()), ([], False))

    def test_rejects_manifest_paths_outside_install_directories(self):
        for path in ("/etc/shadow", "/usr/local/sbin/../../../etc/shadow", "/etc/surreal-ck/server.env"):
            data = copy.deepcopy(MANIFEST)
            data["files"][0]["path"] = path
            self.manifest.write_text(json.dumps(data))
            with self.assertRaises(check.Unavailable):
                check.load_manifest(str(self.manifest))

    def test_reads_regular_files_and_refuses_links(self):
        file, link = self.root / "file", self.root / "link"
        file.write_bytes(b"data")
        file.chmod(0o640)
        link.symlink_to(file)
        self.assertEqual(check.read_host_file(file)[:2], (hashlib.sha256(b"data").hexdigest(), "0640"))
        self.assertEqual(check.read_host_file(link)[0], "")
        self.assertIsNone(check.read_host_file(self.root / "none"))

    def test_sends_through_the_real_helper_to_company_only(self):
        helper = check.load_ops_alert(str(HERE.parent / "ops-alert" / "sck-ops-alert.py"))
        env = self.root / "server.env"
        base = "OPS_ALERT_COMPANY_URL=https://company.example\nOPS_ALERT_COMPANY_KEY=fixture\nOPS_ALERT_WEBHOOK_URL=https://never.invalid\n"
        env.write_text(base)
        with patch.object(helper, "send_company") as company, patch.object(helper, "send") as webhook:
            check.company_sender(helper, env)({"key": "x"})
        self.assertEqual((company.call_args.args[0]["ns"], company.call_args.args[0]["db"]), ("company", "main"))
        webhook.assert_not_called()
        for bad in ("", base + "OPS_ALERT_COMPANY_DB=other\n"):
            env.write_text(bad)
            with self.assertRaises(ValueError):
                check.company_sender(helper, env)


class GenerateTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.tool = self.root / "scripts/deploy/tool.py"
        installer = self.root / generate.INSTALLER
        installer.parent.mkdir(parents=True)
        self.here = self.root / "scripts/deploy/host-files"
        self.here.mkdir()
        self.git("init", "-q", "-b", "main")
        for text in ("one", "two"):
            self.tool.write_text(text)
            self.installer = installer
            installer.write_text(f'WANT_SHA_T="{hashlib.sha256(text.encode()).hexdigest()}"\nfor p in "tool.py:$WANT_SHA_T"; do\n')
            self.git("add", "-A")
            self.git("commit", "-qm", text)
        self.git("update-ref", "refs/remotes/origin/main", "HEAD")
        (self.here / "catalog.json").write_text(json.dumps({
            "groups": [{"name": "g", "files": [["scripts/deploy/tool.py", "/usr/local/sbin/sck-tool", "0755"]]}],
            "previous_versions": {}, "unregistered_paths": {}, "not_compared": {generate.INSTALLER: "安装脚本"}}))

    def git(self, *args):
        subprocess.run(["git", "-C", str(self.root), "-c", "user.name=t", "-c", "user.email=t@example.invalid", *args],
                       check=True, capture_output=True, env={**os.environ, "GIT_CONFIG_GLOBAL": "/dev/null"})

    def run_generate(self, *args):
        err = io.StringIO()
        with patch.multiple(generate, ROOT=self.root, HERE=self.here, MANIFEST=self.here / "manifest.json"), \
                patch("sys.argv", ["generate.py", *args]), contextlib.redirect_stderr(err), contextlib.redirect_stdout(io.StringIO()):
            return generate.main(), err.getvalue()

    def previous(self):
        return [v["sha256"][:8] for v in json.loads((self.here / "manifest.json").read_text())["files"][0]["previous"]]

    def test_history_has_mainline_versions_only_and_is_stable_after_merge(self):
        digest = lambda text: hashlib.sha256(text.encode()).hexdigest()[:8]
        self.assertEqual(self.run_generate()[0], 0)
        self.assertEqual(self.previous(), [digest("one")])
        self.git("checkout", "-qb", "feature")
        for text in ("draft", "three"):
            self.tool.write_text(text)
            self.installer.write_text(self.installer.read_text().replace(
                json.loads((self.here / "manifest.json").read_text())["files"][0]["sha256"], hashlib.sha256(text.encode()).hexdigest()))
            self.assertEqual(self.run_generate()[0], 0)
            self.git("add", "-A")
            self.git("commit", "-qm", text)
        self.assertEqual(self.previous(), [digest("two"), digest("one")])
        self.git("checkout", "-q", "main")
        self.git("merge", "-q", "--squash", "feature")
        self.git("commit", "-qm", "squashed")
        self.git("update-ref", "refs/remotes/origin/main", "HEAD")
        self.assertEqual(self.run_generate("--check"), (0, ""))

    def test_check_rejects_stale_manifest_unregistered_files_and_stale_pins(self):
        self.run_generate()
        self.tool.write_text("changed")
        code, err = self.run_generate("--check")
        self.assertEqual(code, 1)
        self.assertIn("manifest.json 与当前文件不一致", err)
        self.assertIn("校验值已过期", err)
        self.tool.write_text("two")
        (self.root / "scripts/deploy/sck-new.timer").write_text("[Timer]")
        runbook = self.root / "docs/runbooks/x.md"
        runbook.parent.mkdir(parents=True)
        runbook.write_text("install /usr/local/sbin/sck-forgotten\n")
        self.git("add", "-A")
        _, err = self.run_generate("--check")
        self.assertIn("sck-new.timer", err)
        self.assertIn("/usr/local/sbin/sck-forgotten", err)


if __name__ == "__main__":
    unittest.main()
