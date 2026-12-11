#!/usr/bin/env python3
"""Classify the pre-upload meeting wait. Do not use for host activation rechecks.

Usage: meeting-defer-sample.py -- <fixed trusted sampler argv...>
Sampler stdout: one ASCII token (clear, occupied or unknown), optional LF.
Outputs: clear/deferred (exit 0), unknown (exit 1). No activation authority.
"""
import subprocess
import sys
import time


def sample(argv):
    try:
        result = subprocess.run(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, timeout=40, check=False)
    except (OSError, subprocess.TimeoutExpired):
        return "unknown"
    if result.returncode != 0:
        return "unknown"
    return {b"clear": "clear", b"clear\n": "clear",
            b"occupied": "occupied", b"occupied\n": "occupied"}.get(result.stdout, "unknown")


def classify(probe, *, clock=time.monotonic, sleep=time.sleep):
    # 25 samples spaced by one minute span only 24 minutes.
    first = previous = None
    observations = 0
    while True:
        state = probe()
        now = clock()
        # Do not certify runner suspension, an interrupted polling stream or a
        # clock anomaly as a 25-minute observed hold. 40s is the sampler bound.
        if previous is not None and not (60 <= now - previous <= 105):
            return "unknown"
        if state == "clear":
            return "clear"
        if state != "occupied":
            return "unknown"
        observations += 1
        if first is None:
            first = now
        if observations >= 26 and now - first >= 1500:
            return "deferred"
        previous = now
        sleep(60)


def main(args):
    result = "unknown"
    if len(args) >= 2 and args[0] == "--":
        try:
            result = classify(lambda: sample(args[1:]))
        except (KeyboardInterrupt, InterruptedError):
            pass
    print(result)
    return 0 if result in ("clear", "deferred") else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
