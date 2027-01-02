#!/usr/bin/env python3
"""Supervise the fixture's fork and emit redacted, best-effort CI evidence."""
import argparse
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import selectors
import signal
import subprocess
import time

RAW_TAIL_BYTES = 16 * 1024
TAIL_LINES = 20
READ_SIZE = 4096
TERM_GRACE_SECONDS = 10
VERSION = re.compile(
    r"(?:[0-9]{1,3}\.){2}[0-9]{1,3}(?:-[a-zA-Z0-9.-]{1,48})?"
    r"\+sha\.([0-9a-f]{7,40}) for linux(?: on |/)(?:x86_64|amd64)"
)
PANIC = re.compile(r"^(?:thread .{1,512} panicked at |panicked at )")
PANIC_LOCATION = re.compile(r"(?:^|[ /\\])([a-z0-9_]{1,32}\.rs):([0-9]{1,6}):([0-9]{1,4}):?$")
# Off-host evidence may contain these static basenames/coordinates, never user paths,
# thread names, query text, raw backtraces, URLs, arguments, or dynamic panic messages.
SAFE_SOURCE_FILES = {"buffer.rs", "ds.rs", "frontier.rs", "graph.rs", "lib.rs", "main.rs",
                     "morsel.rs", "panic.rs", "speculation.rs", "tx.rs"}
SAFE_MESSAGES = {
    "stack backtrace:": "stack backtrace",
    "thread caused non-unwinding panic. aborting.": "non-unwinding Rust panic; aborting",
    "range start is greater than range end in BTreeMap": "invalid Rust map range",
}


def utc_now():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def identity(binary):
    try:
        result = subprocess.run([binary, "version"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                check=True, timeout=2)
        match = VERSION.fullmatch(result.stdout.decode("ascii").strip())
    except (OSError, UnicodeError, subprocess.SubprocessError):
        match = None
    if match is None:
        return None, None
    prefix = match[1]
    expected = os.getenv("FORK_EXPECTED_COMMIT", "")
    if len(prefix) == 40:
        return prefix, prefix
    # CI can supply the full hash from its independently verified production pin.
    trusted_full = expected if re.fullmatch("[0-9a-f]{40}", expected) and expected.startswith(prefix) else None
    return prefix, trusted_full


def project_stderr(raw, byte_truncated):
    lines = raw.decode("utf-8", errors="replace").splitlines()
    if byte_truncated:
        lines = lines[1:]  # Boundary may start inside a partial record.
    truncated = byte_truncated or len(lines) > TAIL_LINES
    sanitized = []
    suppressed = 0
    for line in lines[-TAIL_LINES:]:
        if line in SAFE_MESSAGES:
            sanitized.append(SAFE_MESSAGES[line])
        # Only fixed startup milestones and failure classes, never dynamic log text.
        elif re.search(r"Address already in use \(os error (?:48|98|10048)\)$", line):
            sanitized.append("Address already in use")
        elif line.endswith("Startup complete; instance is now ready to serve"):
            sanitized.append("Startup complete")
        elif re.search(r"Started web server on 127\.0\.0\.1:[0-9]{1,5}$", line):
            sanitized.append("Started web server on loopback")
        elif line.endswith("Started kvs store in memory"):
            sanitized.append("Started kvs store in memory")
        elif line.startswith("fatal runtime error: "):
            sanitized.append("Rust fatal runtime error [detail redacted]")
        elif PANIC.match(line):
            location = PANIC_LOCATION.search(line)
            if location and location[1] in SAFE_SOURCE_FILES:
                sanitized.append(f"rust panic [{location[1]}:{location[2]}:{location[3]}]")
            else:
                sanitized.append("rust panic [detail redacted]")
        else:
            suppressed += 1
            sanitized.append("[redacted]")
    return {"lines": sanitized, "redacted_lines": suppressed, "truncated": truncated}


def evidence(event, *, at=None, mono=None, **fields):
    record = {"event": event, "at": at or utc_now(),
              "monotonic_ms": mono if mono is not None else time.monotonic_ns() // 1_000_000,
              **fields}
    try:
        print("fork-evidence " + json.dumps(record, separators=(",", ":")), flush=True)
    except OSError:
        pass  # Evidence must never change the fixture outcome.


def signal_fork(pid, signum, report):
    at, mono = utc_now(), time.monotonic_ns() // 1_000_000
    try:
        os.kill(pid, signum)
        result = "sent"
    except ProcessLookupError:
        result = "not_running"
    except PermissionError:
        result = "denied"
    except OSError:
        result = "error"
    # "sent" is the syscall result, not a claim the child handled this signal.
    report("signal", at=at, mono=mono, signal=signum.name, result=result)


def report_exit(status, report):
    if os.WIFEXITED(status):
        report("exit", exit_code=os.WEXITSTATUS(status), signal=None, signal_number=None,
               core_dumped=False)
    elif os.WIFSIGNALED(status):
        signum = os.WTERMSIG(status)
        try:
            name = signal.Signals(signum).name
        except ValueError:
            name = None
        report("exit", exit_code=None, signal=name, signal_number=signum,
               core_dumped=bool(os.WCOREDUMP(status)) if hasattr(os, "WCOREDUMP") else None)
    else:
        report("evidence_unavailable", part="process_exit")


def supervise(argv, ack_file):
    stop_requested = False

    def request_stop(_signum, _frame):
        nonlocal stop_requested
        stop_requested = True

    def acknowledge_stop():
        if ack_file:
            try:
                ack_file.touch()
            except OSError:
                pass

    signal.signal(signal.SIGTERM, request_stop)
    signal.signal(signal.SIGINT, request_stop)
    prefix, full = identity(argv[0])
    try:
        child = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                 stderr=subprocess.PIPE)
    except OSError:
        evidence("evidence_unavailable", part="fork_start", commit=full, commit_prefix=prefix)
        acknowledge_stop()
        return

    def report(event, **fields):
        evidence(event, pid=child.pid, commit=full, commit_prefix=prefix, **fields)

    report("started")
    deadline = None
    kill_sent = False
    tail = bytearray()
    byte_truncated = False
    fd = child.stderr.fileno()
    os.set_blocking(fd, False)
    with selectors.DefaultSelector() as sel:
        sel.register(fd, selectors.EVENT_READ)
        capture_ended = False

        def fill_tail():
            nonlocal byte_truncated, capture_ended
            try:
                chunk = os.read(fd, READ_SIZE)
            except BlockingIOError:
                return False
            except OSError:
                report("evidence_unavailable", part="stderr")
                chunk = b""
            if not chunk:
                sel.unregister(fd)
                child.stderr.close()
                capture_ended = True
                return False
            tail.extend(chunk)
            if len(tail) > RAW_TAIL_BYTES:
                del tail[:-RAW_TAIL_BYTES]
                byte_truncated = True
            return True

        while True:
            # The supervisor is the sole waiter. Never signal a PID after reaping it.
            # Linux waitpid distinguishes a normal exit of 143 from termination by SIGTERM.
            pid, status = os.waitpid(child.pid, os.WNOHANG)
            if pid:
                child.returncode = os.waitstatus_to_exitcode(status)
                report_exit(status, report)
                acknowledge_stop()
                break
            if stop_requested and deadline is None:
                signal_fork(child.pid, signal.SIGTERM, report)
                acknowledge_stop()
                deadline = time.monotonic() + TERM_GRACE_SECONDS
            elif deadline is not None and not kill_sent and time.monotonic() >= deadline:
                signal_fork(child.pid, signal.SIGKILL, report)
                kill_sent = True
            if sel.select(timeout=0.05):
                fill_tail()

        # Flush queued stderr after reaping, without hanging if another process inherited fd.
        if not capture_ended:
            for _ in range(64):
                if not fill_tail():
                    break
            else:
                byte_truncated = True
            if not capture_ended:
                child.stderr.close()

    # Print even on a normal exit and even if stderr is empty. Never retain the raw stream.
    report("stderr_tail", **project_stderr(bytes(tail), byte_truncated))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--term-ack", type=Path)
    parser.add_argument("argv", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    cmd = args.argv[1:] if args.argv[:1] == ["--"] else args.argv
    if not cmd:
        parser.error("a fixture command is required")
    supervise(cmd, args.term_ack)
