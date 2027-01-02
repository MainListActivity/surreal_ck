#!/usr/bin/env python3
"""Run the pinned historical QA unchanged; retain evidence on window timeout.

Only the isolated synthetic Xvfb session and its app.log are inspected. There
is no additional window search before failure, no refocus, retry or screenshot
substitution, and the pinned QA remains responsible for its exit status.
"""

import argparse
import datetime
import hashlib
import json
import os
from pathlib import Path
import re
import runpy
import stat
import subprocess
import sys
import time

PIN = "825cba58fe8f32c36dc33484666ef3140a2113f5"
STAGES = (
    "historical-baseline",
    "independent-time-reference",
    "candidate-fresh-reference",
    "candidate-comparison",
)
MAX_LOG = 1024 * 1024


def utc():
    return datetime.datetime.now(datetime.timezone.utc).isoformat()


def sanitize(data, home=None):
    # The pinned fixture passes a minimal synthetic environment. Do not
    # dump that environment, Xauthority contents, credentials or local paths.
    original = data
    for path, replacement in (
        (home, b"<fixture-home>"),
        (os.environ.get("XAUTHORITY"), b"<xauthority>"),
        (os.environ.get("RUNNER_TEMP"), b"<runner-temp>"),
        (os.environ.get("GITHUB_WORKSPACE"), b"<workspace>"),
    ):
        if path:
            value = os.fsencode(path)
            if len(value) > 1:
                data = data.replace(value, replacement)
    data = re.sub(
        rb"(?im)(\b(?:authorization|bearer|token|password|secret|api[_-]?key|cookie)\b)([ \t]*[:=][ \t]*|[ \t]+)[^\r\n]*",
        rb"\1\2<redacted>",
        data,
    )
    data = re.sub(rb"-----BEGIN [^-\r\n]*PRIVATE KEY-----.*?-----END [^-\r\n]*PRIVATE KEY-----",
                  b"<redacted-private-key>", data, flags=re.S)
    return data, data != original


def save_bytes(path, data, home=None):
    safe, redacted = sanitize(data, home)
    path.write_bytes(safe)
    return {"originalBytes": len(data), "storedBytes": len(safe), "redacted": redacted,
            "sha256": hashlib.sha256(safe).hexdigest()}


def snapshot_log(path, target):
    if not isinstance(path, Path) or path.name != "app.log":
        return {"available": False, "reason": "unexpected synthetic log path"}
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
        with os.fdopen(fd, "rb") as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode):
                return {"available": False, "reason": "not a regular log"}
            truncated = info.st_size > MAX_LOG
            if truncated:
                head = stream.read(MAX_LOG // 2)
                stream.seek(info.st_size - MAX_LOG // 2)
                data = head + b"\n<diagnostic log middle omitted>\n" + stream.read(MAX_LOG // 2)
            else:
                data = stream.read(info.st_size)
        result = save_bytes(target, data, path.parent)
        return {"available": True, "fileBytesAtOpen": info.st_size,
                "truncated": truncated, **result}
    except OSError as error:
        return {"available": False, "error": type(error).__name__}


def window_list(target):
    # xwininfo's root tree is not restricted to --onlyvisible, PID or title;
    # include all descendants, even those omitted by the original search.
    env = {k: os.environ[k] for k in ("PATH", "DISPLAY", "XAUTHORITY") if k in os.environ}
    env["LC_ALL"] = "C"
    deadline = time.monotonic() + 4
    def command(args):
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return b"", {"status": "diagnostic-budget-exhausted"}
        try:
            run = subprocess.run(args, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                 timeout=min(2, remaining), check=False)
            return run.stdout, {"status": "returned", "exitCode": run.returncode}
        except subprocess.TimeoutExpired as error:
            return error.stdout or b"", {"status": "diagnostic-timeout"}
        except OSError as error:
            return b"", {"status": type(error).__name__}
    tree, status = command(["xwininfo", "-root", "-tree"])
    result = {"tree": {**status, **save_bytes(target / "window-tree.txt", tree)}}
    # Additional map-state and PID/title evidence is bounded independently of
    # the original 150*0.2s search. The complete tree above is always kept.
    ids = list(dict.fromkeys(re.findall(rb"(?m)^\s+(0x[0-9a-fA-F]+)\b", tree)))
    details = []
    for wid in ids[:32]:
        ident = wid.decode("ascii")
        if time.monotonic() >= deadline:
            break
        info, info_status = command(["xwininfo", "-id", ident])
        props, props_status = command(["xprop", "-id", ident, "_NET_WM_PID",
                                       "WM_NAME", "_NET_WM_NAME", "WM_CLASS", "WM_STATE"])
        details.append({"id": ident, "geometry": info_status, "properties": props_status,
                        "info": sanitize(info)[0].decode("utf-8", "replace"),
                        "xprop": sanitize(props)[0].decode("utf-8", "replace")})
    (target / "window-details.json").write_text(json.dumps(details, ensure_ascii=False, indent=2))
    result.update({"treeDescendantIds": len(ids), "detailedIds": len(details),
                   "detailsIncomplete": len(details) != len(ids) or any(
                       item[key].get("exitCode") != 0 for item in details
                       for key in ("geometry", "properties"))})
    return result


class FailureRecorder:
    def __init__(self, script, stage, output):
        self.script = str(script)
        self.stage = stage
        self.output = output
        self.proc = None
        self.log = None
        self.target = None
        self.status = {}

    def write_status(self):
        (self.target / "status.json").write_text(
            json.dumps(self.status, ensure_ascii=False, indent=2) + "\n")

    def before_cleanup(self, frame, start):
        failure_utc = utc()
        elapsed = time.monotonic() - start
        parent = frame.f_back.f_locals
        proc = frame.f_locals["p"]
        self.proc = proc
        self.log = parent.get("log")
        key, case, fixture = parent.get("key"), parent.get("case"), parent.get("name")
        if fixture not in ("member_dialogs_formal", "assistant_dialog", "file_index"):
            fixture = "unknown"
        if key not in ("home", "assistant", "menu", "file"):
            key = "unknown"
        if case not in ("base", "open", "close", "saved"):
            case = "unknown"
        self.target = self.output / self.stage / f"{key}-{case}-pid-{proc.pid}"
        self.target.mkdir(parents=True, exist_ok=False)
        observed = proc.poll()  # None means still alive at the original failure
        self.status = {"stage": self.stage, "scene": key, "case": case, "fixture": fixture,
                       "pid": proc.pid, "failureUtc": failure_utc, "windowWaitElapsedSeconds": elapsed,
                       "originalFailure": "RuntimeError: window", "preCleanupExitCode": observed,
                       "preCleanupProcessAlive": observed is None, "cleanupWaitObserved": False}
        self.write_status()
        self.status["beforeCleanupLog"] = snapshot_log(self.log, self.target / "app-before-cleanup.log")
        self.write_status()
        self.status["windowEvidence"] = window_list(self.target)
        self.write_status()
        print(f"first-chat-reference-diagnostic: saved {self.stage}/{key}-{case}, pid={proc.pid}, preCleanupExitCode={observed}",
              file=sys.stderr, flush=True)

    def after_wait(self, returned, error_type):
        # The original finally called terminate()/wait(timeout=10). This
        # result is post-cleanup, NOT evidence the fixture crashed earlier.
        observed = self.proc.poll()
        self.status.update({"cleanupWaitObserved": True, "cleanupUtc": utc(),
                            "cleanupWaitReturnedNormally": isinstance(returned, int),
                            "cleanupWaitException": error_type if not isinstance(returned, int) else None,
                            "cleanupWaitReturnCode": returned if isinstance(returned, int) else None,
                            "postCleanupExitCode": observed, "postCleanupProcessAlive": observed is None})
        self.status["afterCleanupLog"] = snapshot_log(self.log, self.target / "app-after-cleanup.log")
        self.write_status()

    def trace(self, frame, event, arg):
        if event != "call":
            return None
        if frame.f_code.co_filename == self.script and frame.f_code.co_name == "window":
            started = time.monotonic()
            frame.f_trace_lines = False
            def window_trace(inner, event, arg):
                if event == "exception" and self.proc is None:
                    _kind, error, _tb = arg
                    if isinstance(error, RuntimeError) and str(error) == "window":
                        try:
                            self.before_cleanup(inner, started)
                        except Exception as diagnostic_error:
                            print(f"first-chat-reference-diagnostic: capture failed ({type(diagnostic_error).__name__})",
                                  file=sys.stderr, flush=True)
                return window_trace
            return window_trace
        if (self.proc is not None and self.target is not None
                and frame.f_code is subprocess.Popen.wait.__code__
                and frame.f_locals.get("self") is self.proc
                and frame.f_locals.get("timeout") == 10):
            frame.f_trace_lines = False
            last_exception = None
            def wait_trace(_inner, event, arg):
                nonlocal last_exception
                if event == "exception":
                    last_exception = type(arg[1]).__name__
                if event == "return":
                    try:
                        self.after_wait(arg, last_exception)
                    except Exception as diagnostic_error:
                        print(f"first-chat-reference-diagnostic: cleanup capture failed ({type(diagnostic_error).__name__})",
                              file=sys.stderr, flush=True)
                return wait_trace
            return wait_trace
        return None


def run_original(script, mode, stage, output):
    recorder = FailureRecorder(script, stage, output)
    old_trace, old_argv, old_path = sys.gettrace(), sys.argv, sys.path[:]
    try:
        sys.argv = [str(script), mode]
        sys.path[0] = str(script.parent)
        sys.settrace(recorder.trace)
        # Execute the ORIGINAL file, not a changed copy; do not catch its
        # failure or rerun it. The observer only does I/O on RuntimeError window.
        runpy.run_path(str(script), run_name="__main__")
    finally:
        sys.settrace(old_trace)
        sys.argv = old_argv
        sys.path[:] = old_path


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--stage", choices=STAGES, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("script", type=Path)
    parser.add_argument("mode", choices=("base", "compare"))
    args = parser.parse_args()
    script = args.script.resolve()
    raw = script.read_bytes()
    actual = hashlib.sha1(b"blob " + str(len(raw)).encode() + b"\0" + raw).hexdigest()
    if actual != PIN:
        raise SystemExit("first-chat diagnostic: pinned original QA blob differs")
    run_original(script, args.mode, args.stage, args.output.resolve())


if __name__ == "__main__":
    main()
