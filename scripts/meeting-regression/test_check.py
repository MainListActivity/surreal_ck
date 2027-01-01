"""Offline tests. No accounts or network required."""

import unittest
from unittest.mock import patch

import numpy as np

import check
from meeting_audio import rate, signal


class Checks(unittest.TestCase):
    def setUp(self):
        self.tone = np.tile(signal("b", "46532567")[1], 10)
        self.cycle = [
            dict(name="stop-click", time=9000),
            dict(name="stop-confirmed", time=9800),
            dict(name="allow-click", time=18000),
            dict(name="allowed", time=19000, host=True, guest=True),
            dict(name="before-mic", time=27999, off=True, audio=0),
            dict(name="mic-click", time=28000),
            dict(name="stop-click", time=40000),
            dict(name="stop-confirmed", time=40900),
            dict(name="private-ended", time=50000),
        ]
        self.audio = self.tone.copy()
        self.audio[9 * rate : 30 * rate] = 0
        self.audio[40 * rate :] = 0

    def test_cycle(self):
        with patch.object(check, "recording", return_value=(0, self.audio)):
            check.cycle(self.cycle)
            self.audio[22 * rate] = 500
            with self.assertRaises(ValueError):
                check.cycle(self.cycle)

    def test_loopback(self):
        with self.assertRaises(ValueError):
            check.match(self.tone[: 7 * rate], "B")

    def test_late_audio(self):
        route = {k: [["direct", 0, 0, True]] for k in "AB"}
        rows = [
            dict(name="online", time=40000),
            dict(name="offline", time=0),
            dict(name="pre", routes=route),
            dict(name="post", routes=route),
        ]

        def audio(_, name):
            if "before" in name:
                return 0, self.tone
            return 37000, np.concatenate([np.zeros(14 * rate, dtype="<i2"), self.tone])

        with patch.object(check, "recording", side_effect=audio), patch.object(check, "match", return_value=1):
            with self.assertRaisesRegex(ValueError, "11.000"):
                check.mesh(rows, "direct1")

    def test_exit(self):
        rows = [
            dict(name="before", time=0, tabs=1, state=dict(count=2)),
            dict(name="complete", elapsed=5300),
            dict(name="settled", rows=[dict(t=5300, count=1, left=True)]),
            dict(name="process", exit=0),
        ]
        check.leave(rows, "last1")
        rows[-1]["exit"] = None
        with self.assertRaises(ValueError):
            check.leave(rows, "last1")
