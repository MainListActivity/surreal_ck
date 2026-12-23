#!/usr/bin/env python3
"""CI fixture lifecycle: only isolated stand-in processes, no database or network."""
import importlib.util
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
MONITOR = HERE / "fork-exit-evidence.py"
COMMIT = "261ce7d03b9dc134eecdd0eaf6b8d7508f5afcdc"

FORK = r"""
import os
from pathlib import Path
import signal
import sys
import time
if sys.argv[1] == "version":
    print(os.environ.get("STANDIN_VERSION", "4.0.1-native-quota.5+sha.261ce7d03b9d for linux on x86_64"))
    raise SystemExit(0)
mode = os.environ["STANDIN_MODE"]
if mode == "tail":
    print("abcdefghij " * 6000, file=sys.stderr)
    for i in range(25):
        print(f"untrusted query line {i}", file=sys.stderr)
    print("Authorization: Bearer fixture-value", file=sys.stderr)
    print("https://fixture.invalid/db?token=fixture-query-value", file=sys.stderr)
    print("first.last@example.test", file=sys.stderr)
    print("SELECT sensitive content", file=sys.stderr)
    print("thread 'account-data' (99) panicked at /private/path/ds.rs:120:8:", file=sys.stderr)
    print("data from customer query", file=sys.stderr)
    print("stack backtrace:", file=sys.stderr)
    raise SystemExit(0)
if mode == "regular-exit":
    raise SystemExit(143)
if mode == "polite":
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
if mode == "needs-storage-on-term":
    def finish(*_):
        # Stand-in shutdown work needs storage to stay running until the fork exits.
        time.sleep(0.35)
        stopping = Path(os.environ["STANDIN_STORAGE"])
        sys.exit(87 if list(stopping.glob("*.stopping")) else 0)
    signal.signal(signal.SIGTERM, finish)
Path(os.environ["STANDIN_READY"]).touch()
while True:
    time.sleep(0.1)
"""


def rows(stdout):
    return [json.loads(line.removeprefix("fork-evidence ")) for line in stdout.splitlines()
            if line.startswith("fork-evidence ")]


class EvidenceTests(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)
        self.env = dict(os.environ, STANDIN_READY=str(self.root / "ready"),
                        FORK_EXPECTED_COMMIT=COMMIT)
        self.fork = self.executable("fork", FORK)

    def executable(self, name, code):
        path = self.root / name
        path.write_text(f"#!{sys.executable}\n{code}", encoding="utf-8")
        path.chmod(0o700)
        return path

    def monitor(self, mode, **env):
        return subprocess.Popen(
            [sys.executable, "-B", str(MONITOR), "--term-ack", str(self.root / "acked"),
             "--", str(self.fork), "start"],
            env=dict(self.env, STANDIN_MODE=mode, **env), stdout=subprocess.PIPE,
            stderr=subprocess.PIPE, text=True,
        )

    def observe(self, mode, stop=False, ack=True, **env):
        with self.monitor(mode, **env) as child:
            try:
                if stop:
                    deadline = time.monotonic() + 4
                    while not (self.root / "ready").exists() and child.poll() is None and time.monotonic() < deadline:
                        time.sleep(0.02)
                    self.assertTrue((self.root / "ready").exists(), "stand-in did not start")
                    child.send_signal(signal.SIGTERM)
                stdout, stderr = child.communicate(timeout=5)
                self.assertEqual(child.returncode, 0, stderr)
            finally:
                if child.poll() is None:
                    child.terminate()
                    child.communicate(timeout=12)
        if stop:
            self.assertEqual((self.root / "acked").is_file(), ack)
        return rows(stdout), stdout + stderr

    def test_success_keeps_a_bounded_redacted_stderr_tail(self):
        evidence, output = self.observe("tail")
        self.assertEqual([x["event"] for x in evidence], ["started", "exit", "stderr_tail"])
        started, ended, tail = evidence
        self.assertEqual(started["commit"], COMMIT)
        self.assertEqual(started["commit_prefix"], COMMIT[:12])
        self.assertEqual(ended["pid"], started["pid"])
        self.assertEqual(ended["exit_code"], 0)
        self.assertIsNone(ended["signal"])
        self.assertTrue(tail["truncated"])
        self.assertLessEqual(len(tail["lines"]), 20)
        self.assertLess(len(output.encode()), 4096)
        self.assertIn("rust panic [ds.rs:120:8]", tail["lines"])
        self.assertIn("stack backtrace", tail["lines"])
        for raw in ("fixture-value", "fixture-query-value", "example.test", "SELECT", "/private/path",
                    "account-data", "customer query", "untrusted query line"):
            self.assertNotIn(raw, output)

    def test_numeric_exit_143_is_not_a_signal(self):
        evidence, _ = self.observe("regular-exit")
        ended = next(x for x in evidence if x["event"] == "exit")
        self.assertEqual(ended["exit_code"], 143)
        self.assertIsNone(ended["signal"])
        self.assertFalse(ended["core_dumped"])

    def test_kernel_term_status_is_distinct_from_numeric_exit(self):
        evidence, _ = self.observe("default-term", stop=True)
        started, sent, ended, _ = evidence
        self.assertEqual(sent["event"], "signal")
        self.assertEqual(sent["signal"], "SIGTERM")
        self.assertEqual(sent["result"], "sent")
        self.assertEqual(ended["signal"], "SIGTERM")
        self.assertEqual(ended["signal_number"], signal.SIGTERM)
        self.assertIsNone(ended["exit_code"])
        self.assertFalse(ended["core_dumped"])
        self.assertEqual(started["pid"], sent["pid"])
        self.assertEqual(sent["pid"], ended["pid"])
        self.assertLessEqual(started["monotonic_ms"], sent["monotonic_ms"])
        self.assertLessEqual(sent["monotonic_ms"], ended["monotonic_ms"])
        self.assertRegex(sent["at"], r"^\d{4}-\d{2}-\d{2}T.*Z$")

    def test_kill_has_a_timestamped_attempt_without_claiming_child_received_it(self):
        spec = importlib.util.spec_from_file_location("fork_exit_evidence", MONITOR)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        events = []
        report = lambda event, **fields: events.append((event, fields))
        # No KILL dispatched in this test: observe the reporting contract with stubbed kernel calls.
        with patch.object(module.os, "kill", side_effect=ProcessLookupError) as kill:
            module.signal_fork(4242, signal.SIGKILL, report)
        kill.assert_called_once_with(4242, signal.SIGKILL)
        event, result = events[0]
        self.assertEqual(event, "signal")
        self.assertEqual(result["signal"], "SIGKILL")
        self.assertEqual(result["result"], "not_running")
        self.assertIsInstance(result["mono"], int)
        self.assertRegex(result["at"], r"^\d{4}-\d{2}-\d{2}T.*Z$")

    def test_sent_term_can_result_in_graceful_exit_zero(self):
        evidence, _ = self.observe("polite", stop=True)
        self.assertEqual(evidence[1]["result"], "sent")
        self.assertEqual(evidence[2]["exit_code"], 0)
        self.assertIsNone(evidence[2]["signal"])

    def test_optional_evidence_errors_do_not_change_fork_exit_reporting(self):
        (self.root / "acked").mkdir()  # Unable to write the optional acknowledgement marker.
        evidence, output = self.observe("polite", stop=True, ack=False, STANDIN_VERSION="private URL")
        self.assertIsNone(evidence[0]["commit"])
        self.assertIsNone(evidence[0]["commit_prefix"])
        self.assertEqual(next(x for x in evidence if x["event"] == "exit")["exit_code"], 0)
        self.assertNotIn("private URL", output)

    def test_fixture_reaps_children_and_preserves_command_status(self):
        storage = r"""
import os
from pathlib import Path
import signal
import sys
import time

name = Path(sys.argv[0]).name
state = Path(os.environ["STANDIN_STORAGE"])
def stop(*_):
    (state / (name + ".stopping")).touch()
    sys.exit(0)
signal.signal(signal.SIGTERM, stop)
(state / (name + ".ready")).touch()
while True:
    time.sleep(0.1)
"""
        pd = self.executable("pd-standin", storage)
        tikv = self.executable("tikv-standin", storage)
        self.executable("curl", """
import sys
u = sys.argv[-1]
if u.endswith('/stores'):
    print('{"count":1,"stores":[{"store":{"state_name":"Up"}}]}')
elif u.endswith('/regions'):
    print('{"regions":[{"leader":{"id":1}}]}')
elif u.endswith('/sql'):
    print('[{"status":"OK"}]')
elif not u.endswith('/health'):
    raise SystemExit(2)
""")
        env = dict(self.env, STANDIN_MODE="needs-storage-on-term", STANDIN_STORAGE=str(self.root),
                   PD_BINARY=str(pd), TIKV_BINARY=str(tikv), FORK_BINARY=str(self.fork),
                   PATH=f"{self.root}{os.pathsep}{self.env['PATH']}", TMPDIR=str(self.root))
        for test_exit in (0, 37):
            ready = self.root / "ready"
            ready.unlink(missing_ok=True)
            for marker in self.root.glob("*-standin.*"):
                marker.unlink()
            run = subprocess.run(
                ["bash", str(HERE / "tikv-drain-fixture.sh"), "--", sys.executable, "-c",
                 "import os, pathlib, sys, time\n"
                 "p = pathlib.Path(os.environ['STANDIN_READY'])\n"
                 "store = pathlib.Path(os.environ['STANDIN_STORAGE'])\n"
                 "for _ in range(80):\n"
                 "    if p.exists() and len(list(store.glob('*-standin.ready'))) == 2:\n"
                 "        sys.exit(int(sys.argv[1]))\n"
                 "    time.sleep(0.025)\n"
                 "sys.exit(90)\n", str(test_exit)],
                env=env, capture_output=True, text=True, timeout=20,
            )
            self.assertEqual(run.returncode, test_exit, run.stderr)
            evidence = rows(run.stdout)
            self.assertEqual([x["event"] for x in evidence], ["started", "signal", "exit", "stderr_tail"])
            self.assertEqual(evidence[2]["exit_code"], 0, "storage stopped before the fork finished")
            self.assertTrue((self.root / "pd-standin.stopping").is_file())
            self.assertTrue((self.root / "tikv-standin.stopping").is_file())
            with self.assertRaises(ProcessLookupError):
                os.kill(evidence[0]["pid"], 0)
            self.assertFalse(list(self.root.glob("tmp.*")), "fixture directory was left behind")


if __name__ == "__main__":
    unittest.main()
