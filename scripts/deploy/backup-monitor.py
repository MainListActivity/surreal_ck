#!/usr/bin/env python3
"""Check encrypted backup receipts and R2 readback without restoring or modifying R2."""
import argparse
import datetime as dt
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import tempfile

UTC = dt.timezone.utc
MAX_AGE = dt.timedelta(hours=26)
CHUNK = 1024 * 1024
ALERT = "/usr/local/sbin/sck-ops-alert"
IDP_DIR = Path("/var/lib/sck-idp-d1-backup")
OBJECTS = {
    "idp-d1": re.compile(r"idp-d1-([0-9]{8}T[0-9]{6}Z)\.sql\.age"),
    "surrealdb": re.compile(r"surrealdb-([0-9]{8}T[0-9]{12}Z)\.cms"),
    "meeting": re.compile(r"meeting-evidence-([0-9]{8}T[0-9]{6}Z)-[a-f0-9]{32}\.tar"),
}
PREFIXES = {"idp-d1": "idp-d1", "surrealdb": "surrealdb", "meeting": "meeting-evidence"}
SUFFIX = ".receipt.json"
OBJECT_SHA = re.compile(r"[0-9a-f]{64}")
SAFE_READ = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK


class Failed(Exception):
    """Only raise with a fixed alert category."""


def utc_stamp(kind, match):
    fmt = "%Y%m%dT%H%M%S" + ("%f" if kind == "surrealdb" else "") + "Z"
    return dt.datetime.strptime(match[1], fmt).replace(tzinfo=UTC)


def latest_receipt(directory, kind, remote, now):
    try:
        fd = os.open(directory, SAFE_READ | os.O_DIRECTORY)
    except FileNotFoundError:
        raise Failed("receipt_missing") from None
    try:
        owner = os.fstat(fd)
        if owner.st_uid not in (0, os.geteuid()) or owner.st_mode & 0o022:
            raise Failed("receipt_invalid")
        candidates = []
        for name in os.listdir(fd):
            if not name.endswith(SUFFIX):
                continue
            obj = name.removesuffix(SUFFIX)
            match = OBJECTS[kind].fullmatch(obj)
            if match:
                candidates.append((utc_stamp(kind, match), obj))
        if not candidates:
            raise Failed("receipt_missing")
        when, obj = max(candidates)
        if when > now or (len(candidates) > 1 and
                          sum(stamp == when for stamp, _ in candidates) > 1):
            raise Failed("receipt_invalid")
        with os.fdopen(os.open(obj + SUFFIX, SAFE_READ, dir_fd=fd), "rb") as record:
            info = os.fstat(record.fileno())
            # DB output is 0640 for the monitor group; meetings already use 0600.
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != owner.st_uid
                    or stat.S_IMODE(info.st_mode) not in (0o600, 0o640) or info.st_nlink != 1
                    or not 0 < info.st_size <= 64 * CHUNK):
                raise Failed("receipt_invalid")
            raw = record.read(64 * CHUNK + 1)
        if len(raw) != info.st_size:
            raise Failed("receipt_invalid")
        data = json.loads(raw)
        if (type(data.get("version")) is not int or data["version"] != 1
                or data.get("object") != obj or type(data.get("bytes")) is not int
                or data["bytes"] <= 0 or not OBJECT_SHA.fullmatch(data.get("sha256", ""))
                or not re.fullmatch(r"[A-Za-z0-9_-]+:" + re.escape(remote.split(":", 1)[1]),
                                    data.get("remote", ""))):
            raise Failed("receipt_invalid")
        if kind == "idp-d1" and (data.get("stage") != "verified_remote" or
                data.get("source_sha256") != os.environ.get("IDP_D1_SOURCE_SHA256")):
            raise Failed("receipt_invalid")
        if now - when > MAX_AGE:
            raise Failed("receipt_stale")
        # Older receipts have no such field; only an explicit partial backup is reported.
        return obj, data["bytes"], data["sha256"], data.get("complete", True) is True
    except (OSError, ValueError, TypeError, AttributeError):
        raise Failed("receipt_invalid") from None
    finally:
        os.close(fd)


def rclone(config, *args, timeout=95):
    try:
        result = subprocess.run(["rclone", "--config", str(config), *args], stdin=subprocess.DEVNULL,
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=timeout)
    except (OSError, subprocess.SubprocessError):
        raise Failed("remote_unavailable") from None
    if result.returncode:
        raise Failed("remote_unavailable")
    return result.stdout


def check_version(config):
    line = rclone(config, "version", timeout=10).splitlines()
    version = re.match(rb"rclone v([0-9]+)\.([0-9]+)\.([0-9]+)(?:[-+ ]|$)", line[0]) if line else None
    if version is None or tuple(map(int, version.groups())) < (1, 53, 3):
        raise Failed("config_invalid")


def remote_size(config, remote, obj):
    # 1.53.x has no lsjson --stat. Nonrecursive, one configured prefix, exact
    # basename filter, no hash/modtime/MIME lookups or download.
    raw = rclone(config, "lsjson", remote, "--files-only", "--no-modtime", "--no-mimetype",
                 "--include", "/" + obj)
    try:
        entries = json.loads(raw)
        if type(entries) is not list:
            raise ValueError
        matches = [e for e in entries if e["Path"] == obj and e["IsDir"] is False]
        if not matches:
            raise Failed("object_missing")
        if len(matches) != 1 or type(matches[0]["Size"]) is not int or matches[0]["Size"] < 0:
            raise ValueError
        return matches[0]["Size"]
    except (ValueError, TypeError, KeyError):
        raise Failed("remote_unavailable") from None


def check_digest(config, destination, scratch, size, expected):
    n = 0
    digest = hashlib.sha256()
    try:
        # Unlinked at open (or removed on close); never create a reusable restore artifact.
        with tempfile.TemporaryFile(dir=scratch) as data:
            with subprocess.Popen(["rclone", "--config", str(config), "cat", destination],
                                  stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                  stderr=subprocess.DEVNULL) as child:
                try:
                    while chunk := child.stdout.read(min(CHUNK, size - n + 1)):
                        n += len(chunk)
                        if n > size:
                            raise Failed("size_mismatch")
                        data.write(chunk)
                    if child.wait() != 0:
                        raise Failed("remote_unavailable")
                finally:
                    if child.poll() is None:
                        child.kill()
            if n != size:
                raise Failed("size_mismatch")
            data.seek(0)
            while chunk := data.read(CHUNK):
                digest.update(chunk)
    except (OSError, subprocess.SubprocessError):
        raise Failed("remote_unavailable") from None
    if digest.hexdigest() != expected:
        raise Failed("digest_mismatch")


def check(args, kind, directory, remote, now):
    if kind == "idp-d1" and not OBJECT_SHA.fullmatch(os.getenv("IDP_D1_SOURCE_SHA256", "")):
        raise Failed("config_invalid")
    if not re.fullmatch(r"[A-Za-z0-9_-]+:[a-z0-9][a-z0-9.-]*/" + PREFIXES[kind], remote):
        raise Failed("config_invalid")
    obj, size, sha, complete = latest_receipt(directory, kind, remote, now)
    if remote_size(args.rclone_config, remote, obj) != size:
        raise Failed("size_mismatch")
    if args.mode == "integrity":
        check_digest(args.rclone_config, remote + "/" + obj, args.scratch, size, sha)
    if not complete:
        raise Failed("backup_failed")


def alert(env, kind, category):
    # Do not propagate raw helper output or exception context.
    try:
        return subprocess.run([ALERT, "--env-file", str(env), "--company-only", "--backup-check",
                               kind, category], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                              stderr=subprocess.DEVNULL, timeout=25).returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


def private_file(path):
    s = path.stat(follow_symlinks=False)
    return stat.S_ISREG(s.st_mode) and not s.st_mode & 0o077 and s.st_uid in (0, os.geteuid())


def main(argv=None, now=None):
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("mode", choices=("freshness", "integrity"))
    for name in ("db-receipts", "meeting-receipts", "rclone-config", "alert-env", "scratch"):
        p.add_argument("--" + name, type=Path, required=True)
    for name in ("db-remote", "meeting-remote"):
        p.add_argument("--" + name, required=True)
    args = p.parse_args(argv)
    os.umask(0o077)
    now = now or dt.datetime.now(UTC)
    failed = undelivered = False
    try:
        if not private_file(args.rclone_config) or not private_file(args.alert_env):
            raise Failed("config_invalid")
        if args.mode == "integrity":
            scratch = args.scratch.stat(follow_symlinks=False)
            if (not stat.S_ISDIR(scratch.st_mode) or scratch.st_mode & 0o077
                    or scratch.st_uid != os.geteuid()):
                raise Failed("config_invalid")
        check_version(args.rclone_config)
        common_failure = None
    except OSError:
        common_failure = "config_invalid"
    except Failed as problem:
        common_failure = str(problem)
    targets = [
        ("surrealdb", args.db_receipts, args.db_remote),
        ("meeting", args.meeting_receipts, args.meeting_remote),
    ]
    # Neither field set means this backup is not enabled; one alone is a broken configuration.
    if os.getenv("IDP_D1_MONITOR_REMOTE") or os.getenv("IDP_D1_SOURCE_SHA256"):
        targets.append(("idp-d1", IDP_DIR, os.getenv("IDP_D1_MONITOR_REMOTE", "")))
    else:
        print(f"backup-monitor kind=idp-d1 check={args.mode} status=not_enabled")
    for kind, directory, remote in targets:
        label = f"backup-monitor kind={kind} check={args.mode}"
        try:
            if common_failure:
                raise Failed(common_failure)
            check(args, kind, directory, remote, now)
        except Failed as problem:
            failed = True
            delivered = alert(args.alert_env, kind, str(problem))
            undelivered |= not delivered
            print(f"{label} status=failed category={problem} alert={'ok' if delivered else 'failed'}")
        else:
            print(f"{label} status=ok")
    return 1 if undelivered else (10 if failed else 0)


if __name__ == "__main__":
    # Never print traceback or variable arguments on unexpected failures.
    try:
        code = main()
    except Exception:
        print("backup-monitor status=failed category=monitor_failed")
        code = 1
    raise SystemExit(code)
