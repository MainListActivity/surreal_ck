#!/usr/bin/env python3
"""D50: copy sealed encrypted vault objects; never decrypt, delete remote objects or publish a restore."""
import argparse
import base64
import contextlib
import datetime as dt
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tarfile
import tempfile
import threading
import uuid

REMOTE = re.compile(r"[A-Za-z0-9_-]+:[a-z0-9][a-z0-9.-]*/meeting-evidence")
OBJECT = re.compile(r"meeting-evidence-(\d{8}T\d{6}Z)-[a-f0-9]{32}\.tar")
SCOPE = re.compile(r"v1/[A-Za-z0-9_-]{1,128}/[a-f0-9]{64}")
NAME = r"[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}"
MARKER = "audit/delete-intent.json"
ROOT = "root.sha256"
# Early correction records live beside the audit objects; new ones are ordinary files/ payloads.
LEGACY_CORRECTION = re.compile(r"audit/correction-v[0-9]+\.json")
INCOMPLETE = 3
PART = 1024 * 1024
FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
DIRECTORY = FLAGS | os.O_DIRECTORY


def require(condition, msg):
    if not condition:
        raise ValueError(msg)


def allowed(p):
    return bool(p in {ROOT, "manifest.json", "tsa-response.bin"} or re.fullmatch(
        rf"ledger/[0-9]{{16}}\.json|audit/(?:[a-f0-9-]{{36}}-(?:grant|download)|delete-(?:intent|complete|managed-complete)|seal-spool-(?:intent|complete))\.json|files/{NAME}|chunks/{NAME}/[0-9]+", p)
        or LEGACY_CORRECTION.fullmatch(p))


def payload(p):
    return bool(p.startswith(("files/", "chunks/")) or LEGACY_CORRECTION.fullmatch(p))


def split(name):
    parts = name.split("/", 3)
    require(len(parts) == 4 and SCOPE.fullmatch("/".join(parts[:3])) and allowed(parts[3]), "invalid vault object name")
    return "/".join(parts[:3]), parts[3]


def stamp(st):
    return st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns, st.st_ctime_ns


def validate_dir(path):
    path = Path(path).absolute()
    require(path.is_dir() and path.resolve(strict=True) == path and path != Path("/"), "directories must be canonical and independent")
    s = path.stat()
    require(s.st_uid == os.geteuid() and stat.S_IMODE(s.st_mode) == 0o700, "private directories must be owned by the service user and mode 0700")
    return path


def disjoint(*paths):
    for i, a in enumerate(paths):
        for b in paths[i + 1:]:
            require(a != b and a not in b.parents and b not in a.parents, "overlapping directories not allowed")


@contextlib.contextmanager
def openat(parent, path, flags):
    fd = os.open(path, flags, dir_fd=parent)
    try:
        yield fd
    finally:
        os.close(fd)


@contextlib.contextmanager
def source(root, name):
    with contextlib.ExitStack() as stack:
        parent = stack.enter_context(openat(None, root, DIRECTORY))
        parts = name.split("/")
        for part in parts[:-1]:
            parent = stack.enter_context(openat(parent, part, DIRECTORY))
        fd = stack.enter_context(openat(parent, parts[-1], FLAGS))
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_uid == os.geteuid()
                and stat.S_IMODE(info.st_mode) == 0o600, "unsafe vault object")
        with os.fdopen(os.dup(fd), "rb") as f:
            yield f, info


def inventory(root):
    """Known objects must be valid. Unknown names are never copied, only reported, so one cannot stop the others."""
    files, pending, unknown = {}, [], []
    def is_dir(fd, name):
        return stat.S_ISDIR(os.stat(name, dir_fd=fd, follow_symlinks=False).st_mode)

    def collect(fd, prefix):
        for name in sorted(os.listdir(fd)):
            key = f"{prefix}/{name}"
            if name.startswith("."):
                if not re.fullmatch(r"\.[a-f0-9-]{36}\.(?:tmp|purge)", name):
                    unknown.append(key)
                continue
            rel = key.split("/", 3)[3]
            if is_dir(fd, name):
                if rel in {"audit", "chunks", "ledger", "files"} or re.fullmatch(rf"chunks/{NAME}", rel):
                    with openat(fd, name, DIRECTORY) as child:
                        collect(child, key)
                else:
                    unknown.append(key)
            elif not allowed(rel):
                unknown.append(key)
            else:
                info = os.stat(name, dir_fd=fd, follow_symlinks=False)
                require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_uid == os.geteuid() and stat.S_IMODE(info.st_mode) == 0o600
                        and (info.st_size >= 88 or (payload(rel) and info.st_size == 0)), "invalid ciphertext or file permissions")
                files[key] = stamp(info)
    with openat(None, root, DIRECTORY) as base:
        with openat(base, "v1", DIRECTORY) as v1:
            for ws in sorted(os.listdir(v1)):
                if not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", ws) or not is_dir(v1, ws):
                    unknown.append(f"v1/{ws}")
                    continue
                with openat(v1, ws, DIRECTORY) as workspace:
                    for meeting in sorted(os.listdir(workspace)):
                        if ws == "evidence-jobs" and meeting == "finalization":
                            continue
                        prefix = f"v1/{ws}/{meeting}"
                        if not SCOPE.fullmatch(prefix) or not is_dir(workspace, meeting):
                            unknown.append(prefix)
                            continue
                        with openat(workspace, meeting, DIRECTORY) as scope:
                            if ROOT not in os.listdir(scope):
                                pending.append(prefix)
                                continue
                            collect(scope, prefix)
    return files, pending, unknown


def bytes_at(root, key, expected):
    with source(root, key) as (f, info):
        require(stamp(info) == expected and info.st_size <= 65536, "authority object changed or invalid")
        data = f.read(65537)
        require(len(data) == info.st_size and stamp(os.fstat(f.fileno())) == expected, "authority object changed")
        return data


def digest_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(PART), b""):
            h.update(chunk)
    return h.hexdigest()


# Only these fixed labels can be emitted. Upstream errors can include URLs,
# remote names, config paths and signed request details; never echo a raw line.
RCLONE_ERRORS = [
    ("unknown flag", re.compile(rb"unknown (?:flag|command)|flag provided but not defined", re.I)),
    ("auth", re.compile(rb"access[ ]?denied|invalidaccesskeyid|signaturedoesnotmatch|expiredtoken|invalidtoken|no valid credential|unauthorized|forbidden|\b(?:401|403)\b", re.I)),
    ("not found", re.compile(rb"nosuchkey|nosuchbucket|not found|status code: 404", re.I)),
    ("network", re.compile(rb"timeout|deadline exceeded|no such host|dial tcp|connection (?:refused|reset)|unexpected eof|tls|x509|status code: 5[0-9]{2}", re.I)),
    ("s3 protocol", re.compile(rb"notimplemented|invalidrequest|invalidpart|entitytoolarge|entitytoosmall|bad digest", re.I)),
]


def check_rclone_version():
    try:
        v = subprocess.run(["rclone", "version"], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                           stderr=subprocess.DEVNULL, check=False, timeout=10)
    except FileNotFoundError:
        raise ValueError("rclone missing; install rclone >= 1.53.3") from None
    except subprocess.TimeoutExpired:
        raise ValueError("rclone version probe timed out") from None
    require(v.returncode == 0, f"rclone version probe failed: exit={v.returncode}")
    m = re.match(rb"rclone v([0-9]{1,4})\.([0-9]{1,4})\.([0-9]{1,4})(?=[-+\r\n ]|$)", v.stdout)
    require(m, "rclone version unrecognized; need >= 1.53.3")
    version = tuple(map(int, m.groups()))
    require(version >= (1, 53, 3), f"rclone {'.'.join(map(str, version))} unsupported; need >= 1.53.3")


def transfer(cmd, phase, inp=None, out=None, hash_output=False):
    priority = len(RCLONE_ERRORS)
    digest = hashlib.sha256() if hash_output else None
    size = 0
    with subprocess.Popen(cmd, stdin=inp if inp is not None else subprocess.DEVNULL,
                          stdout=subprocess.PIPE if hash_output else (out if out is not None else subprocess.DEVNULL),
                          stderr=subprocess.PIPE) as proc:
        def classify():
            nonlocal priority
            # Keep draining even after a match. Limit memory even on maliciously long lines.
            for line in iter(lambda: proc.stderr.readline(8192), b""):
                for i in range(priority):
                    if RCLONE_ERRORS[i][1].search(line):
                        priority = i
                        break

        observer = threading.Thread(target=classify)
        observer.start()
        try:
            if digest is not None:
                for chunk in iter(lambda: proc.stdout.read(PART), b""):
                    digest.update(chunk)
                    size += len(chunk)
            status = proc.wait()
        finally:
            if proc.poll() is None:
                proc.kill()
            observer.join()

    label = RCLONE_ERRORS[priority][0] if priority < len(RCLONE_ERRORS) else "other"
    require(status == 0, f"R2 {phase} failed: rclone exit={status} category={label}")
    if digest is not None:
        return size, digest.hexdigest()


def make_snapshot(root, tarpath, inv):
    roots = {}
    deleted = {split(k)[0] for k in inv if k.endswith("/" + MARKER)}
    with tarfile.open(tarpath, "x", format=tarfile.GNU_FORMAT) as tar:
        for k, version in inv.items():
            scope, rel = split(k)
            if rel == ROOT:
                raw = bytes_at(root, k, version)
                require(len(raw) == 120, "invalid encrypted trusted root")
                roots[scope] = base64.b64encode(raw).decode("ascii")
                continue
            size = 0 if scope in deleted and payload(rel) else version[2]
            entry = tarfile.TarInfo(k)
            entry.size, entry.mode, entry.mtime = size, 0o600, 0
            with source(root, k) as (src, info):
                require(stamp(info) == version, "vault changed while snapshotting")
                tar.addfile(entry, src)
                require(stamp(os.fstat(src.fileno())) == version, "vault changed while snapshotting")
    return roots


def fsyncdir(path):
    with openat(None, path, DIRECTORY) as fd:
        os.fsync(fd)


def deletion_fences(root, custody, inv, scopes, write):
    # Custody is independent of both the backed-up volume and R2. Once observed,
    # an intent is monotonic; a stale or restored live volume cannot renew its media TTL.
    for scope in scopes:
        marker = scope + "/" + MARKER
        anchor = "deletion-fences/" + scope + ".sha256"
        digest = hashlib.sha256(bytes_at(root, marker, inv[marker])).hexdigest().encode() if marker in inv else None
        try:
            with source(custody, anchor) as (f, info):
                require(info.st_size == 64 and digest == f.read(65), "current authority contradicts durable deletion fence")
        except FileNotFoundError:
            if write and digest is not None:
                target = custody / anchor
                target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
                require(target.parent == target.parent.resolve(strict=True), "unsafe custody fence path")
                with tempfile.NamedTemporaryFile(dir=target.parent) as tmp:
                    tmp.write(digest); tmp.flush(); os.fsync(tmp.fileno())
                    os.link(tmp.name, target)
                    fsyncdir(target.parent)


def backup(args, work, root, custody, cmd):
    now = dt.datetime.now(dt.timezone.utc)
    obj = f"meeting-evidence-{now:%Y%m%dT%H%M%SZ}-{uuid.uuid4().hex}.tar"
    tarpath = work / "snapshot.tar"
    inv, pending, unknown = inventory(root)
    require(inv, "no sealed vault to back up")
    deletion_fences(root, custody, inv, {split(k)[0] for k in inv}, True)
    roots = make_snapshot(root, tarpath, inv)
    sha = digest_file(tarpath)
    require(inventory(root)[0] == inv, "vault changed; no upload")
    # Allocate a write-once object name before PUT. Even a failed attempt is not
    # retried at the same key; R2 lifecycle age can never be reset by this CLI.
    with (custody / (obj + ".reserved")).open("xb") as reservation:
        reservation.flush(); os.fsync(reservation.fileno())
    fsyncdir(custody)
    dest = args.remote + "/" + obj
    with open(tarpath, "rb") as src:
        # rclone 1.53.x lacks rcat --size. Unknown-length streaming is supported
        # by the S3 backend; keep local size and full-byte SHA verification.
        transfer([*cmd, "rcat", dest], "upload", inp=src)
    size = tarpath.stat().st_size
    remote_size, remote_sha = transfer([*cmd, "cat", dest], "readback", hash_output=True)
    require(remote_size == size and remote_sha == sha, "remote ciphertext size or digest mismatch")
    require(inventory(root)[0] == inv, "vault changed during upload; no custody receipt issued")
    deletions = {split(k)[0]: hashlib.sha256(bytes_at(root, k, inv[k])).hexdigest()
                 for k in inv if k.endswith("/" + MARKER)}
    record = dict(version=1, deletions=deletions, remote=args.remote, object=obj, sha256=sha, bytes=size, roots=roots,
                  unsealed_skipped=len(pending), complete=not unknown, unrecognized=len(unknown), unrecognized_objects=unknown[:50])
    target = custody / (obj + ".receipt.json")
    with tempfile.NamedTemporaryFile(dir=custody, prefix=".receipt-", mode="w") as tmp:
        json.dump(record, tmp, separators=(",", ":")); tmp.flush(); os.fsync(tmp.fileno())
        os.link(tmp.name, target)
        fsyncdir(custody)
    return dict(object=obj, sha256=sha, bytes=size, readback_sha256=remote_sha, readback_bytes=remote_size, receipt=str(target),
                sealed=len(roots), unsealed_skipped=len(pending), complete=not unknown, unrecognized=len(unknown))


def read_record(path, remote):
    folder = validate_dir(path.parent)
    with source(folder, path.name) as (f, info):
        require(info.st_size < 64 * 1024 * 1024, "unexpected custody receipt size")
        data = json.load(f)
    obj = data["object"]
    match = OBJECT.fullmatch(obj)
    require(data["version"] == 1 and data["remote"] == remote and match and re.fullmatch("[a-f0-9]{64}", data["sha256"])
            and type(data["bytes"]) is int and data["bytes"] > 0 and data["roots"], "invalid custody receipt")
    when = dt.datetime.strptime(match[1], "%Y%m%dT%H%M%SZ").replace(tzinfo=dt.timezone.utc)
    require(dt.timedelta(0) <= dt.datetime.now(dt.timezone.utc) - when < dt.timedelta(days=35), "outside 35-day restore window")
    require(isinstance(data.get("deletions"), dict) and all(k in data["roots"] and re.fullmatch("[a-f0-9]{64}", v)
            for k, v in data["deletions"].items()), "missing or invalid custody deletion checkpoint")
    require(path.name == obj + ".receipt.json", "receipt filename does not match immutable object")
    for key, value in data["roots"].items():
        require(SCOPE.fullmatch(key) and len(base64.b64decode(value, validate=True)) == 120, "invalid custodial encrypted root")
    return data


def check_latest_custody(receipt, record, root, inv):
    # Custody lives on an independently protected mount. In addition to the current
    # authority, enforce all later independently witnessed delete-intent ciphertexts.
    # Never use the object store's chronology/listing as proof of current authorization.
    names = sorted(os.listdir(receipt.parent))
    for name in names:
        match = OBJECT.fullmatch(name.removesuffix(".receipt.json"))
        if not name.endswith(".receipt.json") or not match or match[1] < OBJECT.fullmatch(record["object"])[1]:
            continue
        check = read_record(receipt.parent / name, record["remote"])
        for scope, digest in check["deletions"].items():
            if scope in record["roots"]:
                k = scope + "/" + MARKER
                require(k in inv and hashlib.sha256(bytes_at(root, k, inv[k])).hexdigest() == digest,
                        "current authority is stale relative to independent custody")


def put(path, stream=None, data=b""):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with path.open("xb") as f:
        if stream:
            while chunk := stream.read(PART):
                f.write(chunk)
        else:
            f.write(data)
        f.flush(); os.fsync(f.fileno())


def fetch_archive(args, work, cmd):
    data = read_record(args.receipt, args.remote)
    archive = work / "download.tar"
    with archive.open("xb") as out:
        transfer([*cmd, "cat", args.remote + "/" + data["object"]], "restore download", out=out)
    require(archive.stat().st_size == data["bytes"] and digest_file(archive) == data["sha256"], "archive digest mismatch")
    return data, archive


def safe_member(member, roots, seen):
    scope, rel = split(member.name)
    require(scope in roots and rel != ROOT and member.type == tarfile.REGTYPE and not member.pax_headers
            and member.name not in seen and (member.size >= 88 or (payload(rel) and member.size == 0)), "unsafe or duplicate archive entry")
    seen.add(member.name)
    return scope, rel


def stage_loss(args, work, root, parent, cmd):
    data, archive = fetch_archive(args, work, cmd)
    require(root is None, "invalid loss staging context")
    roots = data["roots"]
    blocked = set(data["deletions"])
    for scope in roots:
        try:
            with source(args.receipt.parent, "deletion-fences/" + scope + ".sha256") as (f, info):
                require(info.st_size == 64 and re.fullmatch(b"[a-f0-9]{64}", f.read(65)), "invalid independent deletion fence")
                blocked.add(scope)
        except FileNotFoundError:
            pass
    # No plaintext, no vault tree, no trusted roots, no promotion mechanism.
    with tempfile.TemporaryDirectory(prefix=".lost-volume-", dir=parent) as tmp:
        out = Path(tmp) / "stage"
        out.mkdir(mode=0o700)
        seen = set()
        with tarfile.open(archive, "r:") as src, tarfile.open(out / "BLOCKED-ciphertext.tar", "x", format=tarfile.GNU_FORMAT) as dest:
            for member in src:
                scope, rel = safe_member(member, roots, seen)
                if scope in blocked and payload(rel):
                    dest.addfile(tarfile.TarInfo(member.name))
                else:
                    with src.extractfile(member) as content:
                        dest.addfile(member, content)
        require(all(scope + "/manifest.json" in seen for scope in roots), "archive missing manifest")
        with open(out / "BLOCKED-ciphertext.tar", "rb") as checked:
            os.fsync(checked.fileno())
        put(out / "BLOCKED-NO-CURRENT-DELETION-AUTHORITY", data=b"No live vault or authorization. Independent current deletion reconciliation required.\n")
        fsyncdir(out)
        stage = parent / ("blocked-" + uuid.uuid4().hex)
        out.rename(stage)
        fsyncdir(parent)
    return dict(stage=str(stage), sha256=data["sha256"], complete=data.get("complete"), blocked=True, known_deleted_scopes=len(blocked))


def restore(args, work, root, parent, cmd):
    data, archive = fetch_archive(args, work, cmd)
    inv = inventory(root)[0]
    roots = data["roots"]
    for scope, wrapped in roots.items():
        key = scope + "/" + ROOT
        require(key in inv and bytes_at(root, key, inv[key]) == base64.b64decode(wrapped), "missing or mismatched current authority")
    deletion_fences(root, args.receipt.parent, inv, roots, False)
    check_latest_custody(args.receipt, data, root, inv)
    blocked = {scope for scope in roots if scope + "/" + MARKER in inv}
    with tempfile.TemporaryDirectory(prefix=".restore-", dir=parent) as temp:
        output = Path(temp) / "stage"
        vault = output / "quarantine"
        seen = set()
        with tarfile.open(archive, "r:") as tar:
            for m in tar:
                scope, rel = safe_member(m, roots, seen)
                if rel.startswith("audit/delete-") and m.name not in inv:
                    raise ValueError("current authority predates archived deletion")
                with tar.extractfile(m) as src:
                    if payload(rel):
                        require(m.name in inv, "incomplete current payload/deletion authority")
                    masked = payload(rel) and (scope in blocked or inv[m.name][2] == 0)
                    put(vault / m.name, None if masked else src)
        for scope, wrapped in roots.items():
            require(scope + "/manifest.json" in seen, "archive missing manifest")
            put(vault / scope / ROOT, data=base64.b64decode(wrapped))
        for k, version in inv.items():
            scope, rel = split(k)
            if scope not in roots or not rel.startswith("audit/delete-"):
                continue
            latest = bytes_at(root, k, version)
            if k in seen:
                require((vault / k).read_bytes() == latest, "conflicting deletion receipt")
            else:
                put(vault / k, data=latest)
        require(inventory(root)[0] == inv, "authority changed; staged restore discarded")
        put(output / "QUARANTINE-NOT-FOR-SERVING", data=b"Offline review only. Never attach to an origin.\n")
        stage = parent / ("restore-" + uuid.uuid4().hex)
        output.rename(stage)
        fsyncdir(parent)
    return dict(stage=str(stage), sha256=data["sha256"], complete=data.get("complete"), deleted_scopes=len(blocked))


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_subparsers(dest="mode", required=True)
    for name in ("backup", "restore", "stage-loss"):
        p = modes.add_parser(name)
        p.add_argument("--remote", required=True)
        for field in (["evidence-dir", "custody-dir"] if name == "backup" else ((["current-evidence-dir"] if name == "restore" else []) + ["receipt", "staging-parent"])) + ["scratch", "rclone-config"]:
            p.add_argument("--" + field, type=Path, required=True)
    args = parser.parse_args()
    require(REMOTE.fullmatch(args.remote), "expected dedicated remote:bucket/meeting-evidence")
    config = args.rclone_config.absolute()
    s = config.lstat()
    require(config == config.resolve(strict=True) and stat.S_ISREG(s.st_mode) and s.st_nlink == 1 and not (s.st_mode & 0o077)
            and s.st_uid in {os.geteuid(), 0}, "unsafe rclone config")
    root = None if args.mode == "stage-loss" else validate_dir(args.evidence_dir if args.mode == "backup" else args.current_evidence_dir)
    dest = validate_dir(args.custody_dir if args.mode == "backup" else args.staging_parent)
    scratch = validate_dir(args.scratch)
    private_dirs = [dest, scratch] + ([root] if root is not None else [])
    if args.mode != "backup":
        private_dirs.append(validate_dir(args.receipt.parent))
    disjoint(*private_dirs)
    require(not any(config.is_relative_to(p) for p in private_dirs), "credentials overlap vault or staging")
    check_rclone_version()
    with contextlib.ExitStack() as stack:
        lock = stack.enter_context(openat(None, dest, DIRECTORY))
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if args.mode != "backup":
            authority = stack.enter_context(openat(None, args.receipt.parent, DIRECTORY))
            fcntl.flock(authority, fcntl.LOCK_SH | fcntl.LOCK_NB)
        with tempfile.TemporaryDirectory(dir=scratch) as tmp:
            cmd = ["rclone", "--config", str(config)]
            task = {"backup": backup, "restore": restore, "stage-loss": stage_loss}[args.mode]
            result = task(args, Path(tmp), root, dest, cmd)
            print(json.dumps(result, separators=(",", ":")))
    if result.get("unrecognized"):
        # The recognized objects are safely stored. Exit non-zero so that systemd raises the alert.
        print(f"meeting evidence backup incomplete: {result['unrecognized']} unrecognized objects not backed up; see custody receipt",
              file=sys.stderr)
        return INCOMPLETE
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, KeyError, TypeError, tarfile.TarError, OverflowError) as error:
        # Never print remote or vault data, credential paths or subprocess stderr.
        print("meeting evidence backup/restore failed: " + (str(error) if type(error) is ValueError else type(error).__name__), file=sys.stderr)
        sys.exit(1)
