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

    def test_process_contract_and_no_log_forwarding(self):
        for stdout, code, expected, expected_rc in (
            ("clear", 0, "clear", 0), ("occupied\nclear", 0, "unknown", 1),
            ("clear", 1, "unknown", 1), ("unknown", 0, "unknown", 1),
            (" clear", 0, "unknown", 1), ("", 0, "unknown", 1),
        ):
            script = f"import sys; print({stdout!r}); print('fixture-private', file=sys.stderr); sys.exit({code})"
            result = subprocess.run([sys.executable, str(path), "--", sys.executable, "-c", script],
                                    capture_output=True, text=True)
            self.assertEqual((result.stdout, result.stderr, result.returncode),
                             (expected + "\n", "", expected_rc))


if __name__ == "__main__":
    unittest.main()
