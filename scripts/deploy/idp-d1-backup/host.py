#!/usr/bin/env python3
"""Run the bounded D1 snapshot helper and publish only verified ciphertext."""
import datetime as dt
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

SNAPSHOT = "/usr/local/sbin/sck-idp-d1-snapshot"


def require(condition):
    if not condition:
        raise ValueError("invalid")


def execute(argv, timeout, **kwargs):
    return subprocess.run(argv, stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                          timeout=timeout, check=True, **kwargs)


def publish(state, record):
    dest = state / (record["object"] + ".receipt.json")
    with tempfile.NamedTemporaryFile(dir=state, mode="w", delete=False) as f:
        tmp = Path(f.name)
        try:
            json.dump(record, f, sort_keys=True)
            f.flush()
            os.fsync(f.fileno())
            os.link(tmp, dest)
        finally:
            tmp.unlink()
    fd = os.open(state, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def run(env):
    cache, state, credentials = (Path(env[k]) for k in (
        "CACHE_DIRECTORY", "STATE_DIRECTORY", "CREDENTIALS_DIRECTORY"))
    for folder in (cache, state):
        st = folder.lstat()
        require(folder.is_absolute() and not folder.is_symlink() and folder.is_dir()
                and st.st_uid == os.geteuid() and not st.st_mode & 0o077)
    remote = env["IDP_D1_REMOTE"]
    require(re.fullmatch(r"[A-Za-z0-9_-]+:[a-z0-9][a-z0-9.-]*/idp-d1", remote))
    account, db = env["CF_ACCOUNT_ID"], env["D1_UUID"]
    source = hashlib.sha256(f"{account}:{db}".encode("ascii")).hexdigest()
    with (state / ".lock").open("a") as lock, tempfile.TemporaryDirectory(dir=cache) as tmp:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        name = dt.datetime.now(dt.timezone.utc).strftime("idp-d1-%Y%m%dT%H%M%SZ.sql.age")
        dst = remote + "/" + name
        file = Path(tmp) / name
        info = json.loads(execute([
            "/usr/bin/python3", "-I", SNAPSHOT, "--account", account, "--database", db,
            "--token-file", str(credentials / "d1.token"), "--recipient", env["OFFSITE_AGE_RECIPIENT"],
            "--age-bin", env.get("AGE_BIN", "/usr/bin/age"), "--output", str(file)
        ], 190, stdout=subprocess.PIPE).stdout)
        size = info["bytes"]
        require(info["stage"] == "encrypted_local_only" and 0 < size == file.stat().st_size
                and hashlib.sha256(file.read_bytes()).hexdigest() == info["sha256"])
        cmd = ["rclone", "--config", str(credentials / "rclone.conf"), "--retries", "1"]
        execute(cmd + ["copyto", str(file), dst, "--immutable"], 240, stdout=subprocess.DEVNULL)
        # Bound both transfer time and bytes. One extra byte detects an oversized object.
        with tempfile.TemporaryFile(dir=tmp) as readback:
            execute(cmd + ["cat", dst, "--count", str(size+1)], 180, stdout=readback)
            require(readback.tell() == size)
            readback.seek(0)
            require(hashlib.sha256(readback.read()).hexdigest() == info["sha256"])
        receipt = {**info, "stage": "verified_remote", "version": 1, "object": name,
                   "remote": remote, "source_sha256": source,
                   "verified_at": dt.datetime.now(dt.timezone.utc).isoformat()}
        publish(state, receipt)
        print(json.dumps({k: receipt[k] for k in
                          ("stage", "object", "bytes", "sha256", "queries", "rows_read", "verified_at")}))


if __name__ == "__main__":
    os.umask(0o077)
    try:
        run(os.environ)
    except Exception:
        sys.exit("idp_d1_backup_failed")
