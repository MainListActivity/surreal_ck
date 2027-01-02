#!/usr/bin/env python3
"""Run the pinned historical QA unchanged; retain evidence on window timeout.

Only the isolated synthetic Xvfb session and its app.log are inspected. A single bounded real X11 probe runs before each original process launch.
There is no additional window search before failure, no refocus, retry or
screenshot substitution; the pinned QA remains responsible for its exit status.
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


def snapshot_log(path, target, *, server=False):
    if not isinstance(path, Path) or path.name != ("xvfb.log" if server else "app.log"):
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
        # Xvfb/xauth may print authentication-related diagnostics. Never retain
        # raw hexadecimal authentication material from the server error file.
        original_bytes = len(data)
        hex_redacted = False
        if server:
            safe = re.sub(rb"(?i)\b[0-9a-f]{32,}\b", b"<redacted-hex>", data)
            hex_redacted = safe != data
            data = safe
        result = save_bytes(target, data, path.parent)
        result.update(originalBytes=original_bytes, redacted=result["redacted"] or hex_redacted)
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
        self.launch_evidence_failed = False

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

    def before_launch(self, frame):
        # The pinned QA's launch() calls Popen with this exact synthetic env.
        # Run one real request on the same authenticated display before the
        # process is created. No retry or change to its window-search budget.
        scope = frame.f_globals
        key, case = scope.get("key"), scope.get("case")
        if key not in ("home", "assistant", "menu", "file") or case not in ("base", "open", "close", "saved"):
            raise RuntimeError("first-chat display probe: unexpected original case")
        target = self.output / self.stage / "display-readiness" / f"{key}-{case}"
        target.mkdir(parents=True, exist_ok=False)
        original_env = scope.get("env", {})
        env = {k: original_env[k] for k in ("PATH", "DISPLAY", "XAUTHORITY") if k in original_env}
        env["LC_ALL"] = "C"
        started = time.monotonic()
        result = {"stage": self.stage, "scene": key, "case": case, "probeStartUtc": utc(),
                  "command": "xwininfo -root", "processLaunched": False}
        data = b""
        try:
            if not env.get("DISPLAY") or not env.get("XAUTHORITY") or not env.get("PATH"):
                result["status"] = "missing-display-context"
            else:
                run = subprocess.run(["xwininfo", "-root"], env=env, stdout=subprocess.PIPE,
                                     stderr=subprocess.STDOUT, timeout=2, check=False)
                data = run.stdout
                result.update(status="returned", exitCode=run.returncode)
        except subprocess.TimeoutExpired as error:
            data = error.stdout or b""
            result["status"] = "timeout"
        except OSError as error:
            result["status"] = type(error).__name__
        # Confirm the original isolated root dimensions, not merely a PID or
        # DISPLAY string. This does not claim the subsequent GTK init succeeds.
        ready = (result.get("exitCode") == 0
                 and re.search(rb"(?m)^\s+Width: 1800\s*$", data) is not None
                 and re.search(rb"(?m)^\s+Height: 1100\s*$", data) is not None
                 and re.search(rb"(?m)^\s+Depth: 24\s*$", data) is not None)
        result.update(ready=ready, probeEndUtc=utc(), elapsedSeconds=time.monotonic() - started,
                      output=save_bytes(target / "root-probe.txt", data))
        (target / "status.json").write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
        print(f"first-chat-display-readiness {self.stage}/{key}-{case}: ready={ready} exit={result.get('exitCode')} status={result['status']}",
              flush=True)
        if not ready:
            raise RuntimeError("first-chat reference: isolated display not ready before launch")
        # The original launch now executes, with all original args/cleanup.
        # Record its actual Popen return independently (not a planned PID).
        frame.f_trace_lines = False
        def launch_trace(_inner, event, arg):
            if event == "return" and isinstance(arg, subprocess.Popen):
                result.update(processLaunched=True, processPid=arg.pid, launchReturnedUtc=utc())
            elif event == "exception":
                result.update(launchException=type(arg[1]).__name__, launchExceptionUtc=utc())
            else:
                return launch_trace
            try:
                (target / "status.json").write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
            except OSError as error:
                # A successful Popen must reach the original caller/finally;
                # an original exception must not be replaced by evidence I/O.
                self.launch_evidence_failed = True
                try:
                    print(f"first-chat-display-readiness: launch evidence write failed ({type(error).__name__})",
                          file=sys.stderr, flush=True)
                except OSError:
                    pass
            return launch_trace
        return launch_trace

    def trace(self, frame, event, arg):
        if event != "call":
            return None
        if frame.f_code.co_filename == self.script and frame.f_code.co_name == "launch":
            return self.before_launch(frame)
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
        # failure or rerun it. The observer gates the original launch and
        # retains evidence on RuntimeError window.
        runpy.run_path(str(script), run_name="__main__")
        if recorder.launch_evidence_failed:
            raise RuntimeError("first-chat reference: could not retain launch evidence")
    finally:
        sys.settrace(old_trace)
        sys.argv = old_argv
        sys.path[:] = old_path


def main():
    if len(sys.argv) == 6 and sys.argv[1] == "--display-server-log":
        source, output, stage = Path(sys.argv[2]), Path(sys.argv[3]), sys.argv[4]
        wrapper_exit = int(sys.argv[5])
        if stage not in STAGES:
            raise SystemExit("invalid display diagnostic stage")
        target = output.resolve() / stage
        target.mkdir(parents=True, exist_ok=True)
        info = snapshot_log(source, target / "xvfb-server.log", server=True)
        info.update(xvfbRunExitCode=wrapper_exit, capturedUtc=utc())
        (target / "xvfb-server-log.json").write_text(json.dumps(info, indent=2) + "\n")
        return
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
