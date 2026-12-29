#!/usr/bin/env python3
import importlib.util
from pathlib import Path
import subprocess
import sys
import unittest

path = Path(__file__).with_name("meeting-defer-sample.py")
spec = importlib.util.spec_from_file_location("meeting_defer_sample", path)
gate = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gate)


def simulate(states, interval=60):
    clock = [0]
    def sleep(seconds):
        assert seconds == 60
        clock[0] += interval
    return gate.classify(iter(states).__next__, clock=lambda: clock[0], sleep=sleep), clock[0]


class GateTest(unittest.TestCase):
    def test_only_full_window_is_deferred(self):
        self.assertEqual(simulate(["occupied"] * 26), ("deferred", 1500))
        self.assertEqual(simulate(["occupied"] * 25 + ["clear"]), ("clear", 1500))
        self.assertEqual(simulate(["occupied"] * 25 + ["unknown"]), ("unknown", 1500))

    def test_missing_poll_cannot_certify_deferral(self):
        for delay in (0, 59, 106, 1500):
            self.assertEqual(simulate(["occupied"] * 2, delay)[0], "unknown")
        self.assertEqual(simulate(["clear"]), ("clear", 0))

    def test_actual_gate_contract_missing_duplicate_uncertain_and_malformed_counts(self):
        for output in [b"active_rooms=0", b"active_rooms=0\n"]:
            self.assertEqual(gate.classify_output(output), "clear")
        for output in [b"active_rooms=1", b"active_rooms=20\n", b"active_rooms=4294967295"]:
            self.assertEqual(gate.classify_output(output), "occupied")
        for output in [b"gate_state=unknown\nactive_rooms=0\n", b"active_rooms=0\ngate_state=unknown",
                       b"active_rooms=0\nactive_rooms=0", b"active_rooms=-1", b"active_rooms=00",
                       b"active_rooms=1.0", b"active_rooms=4294967296", b"", b"clear", b"occupied"]:
            self.assertEqual(gate.classify_output(output), "unknown")

    def test_real_unconfigured_gate_can_never_certify_clear(self):
        import os
        import tempfile
        with tempfile.TemporaryDirectory() as temp:
            sampler = path.with_name("meeting-deploy-gate.sh")
            result = subprocess.run(["bash", str(sampler)], capture_output=True, check=True,
                                    env={**os.environ, "ORIGIN_ENV_FILE": str(Path(temp) / "missing")})
            self.assertEqual(result.stdout, b"gate_state=unknown\nactive_rooms=0\n")
            self.assertEqual(gate.classify_output(result.stdout), "unknown")

    def test_process_contract_and_no_log_forwarding(self):
        for stdout, code, expected, expected_rc in (
            ("active_rooms=0", 0, "clear", 0), ("occupied\nclear", 0, "unknown", 1),
            ("active_rooms=0", 1, "unknown", 1), ("unknown", 0, "unknown", 1),
            (" clear", 0, "unknown", 1), ("", 0, "unknown", 1),
        ):
            script = f"import sys; print({stdout!r}); print('fixture-private', file=sys.stderr); sys.exit({code})"
            result = subprocess.run([sys.executable, str(path), "--", sys.executable, "-c", script],
                                    capture_output=True, text=True)
            self.assertEqual((result.stdout, result.stderr, result.returncode),
                             (expected + "\n", "", expected_rc))


if __name__ == "__main__":
    unittest.main()
