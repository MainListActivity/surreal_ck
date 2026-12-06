#!/usr/bin/env python3
"""异地备份交付状态，并在独立恢复环境解包。"""

import argparse
from contextlib import contextmanager
import datetime
import gzip
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import zlib

KEY = "license-signing-key.pem"
OBJECT = re.compile(r"delivery-state-[0-9]{8}T[0-9]{12}Z\.cms")
REMOTE = re.compile(r"[A-Za-z0-9_-]+:[a-z0-9-]+/delivery-state(?:/[a-z0-9-]+)?")
DIGEST = re.compile(r"[a-f0-9]{64}")
ORDER = re.compile(r"txn_[a-z0-9]{26}")
UPGRADE = re.compile(r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}")
CHUNK = 1024 * 1024

# 同一份文件白名单用于备份与恢复。未列出的目录不遍历。
PATHS = (
    (KEY,),
    ("licenses", re.compile(r"lic_[a-f0-9]{64}"), re.compile(r"\d{4}-\d{2}-\d{2}\.json", re.ASCII)),
    ("orders", ORDER, frozenset({
        "provisioned.json", "progress.json", "delivery-report.json", "revoke-attempted", "revoked",
        "known_hosts", "id_ed25519.pub", "install-ssh-audit.json", "revoke-ssh-audit.json", "tofu.key",
    })),
    ("orders", ORDER, "tofu", frozenset({"terraform.tfstate", "terraform.tfstate.backup"})),
    (ORDER, frozenset({"ma-hono-identity.json", "ma-hono-tenant.done", "ma-hono-client.done", "ma-hono-administrator.done"})),
    ("upgrades", UPGRADE, "orders", ORDER, frozenset({
        "input.json", "offer.json", "outcome.json", "switch-requested", "upgrade-report.json",
        "upgrade-ssh-audit.json", "known_hosts", "id_ed25519.pub", "revoked",
    })),
)


class BackupError(RuntimeError):
    pass


def matches(rule, name):
    if isinstance(rule, str):
        return rule == name
    if isinstance(rule, re.Pattern):
        return rule.fullmatch(name) is not None
    return name in rule


def entry_kind(parts):
    for allowed in PATHS:
        if len(parts) <= len(allowed) and all(matches(rule, name) for rule, name in zip(allowed, parts)):
            return "file" if len(parts) == len(allowed) else "directory"
    return None


@contextmanager
def private_directory(path, parent=None):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
    try:
        info = os.fstat(fd)
        if info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o700:
            raise BackupError("目录须由执行用户持有且权限为 0700")
        yield fd
    finally:
        os.close(fd)


def fingerprint(info):
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


def collect(directory, parts, files, archive=None):
    for name in sorted(os.listdir(directory)):
        path = (*parts, name)
        kind = entry_kind(path)
        if kind == "directory":
            with private_directory(name, directory) as child:
                collect(child, path, files, archive)
        elif kind == "file":
            fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
            with os.fdopen(fd, "rb") as source:
                info = os.fstat(source.fileno())
                if (not stat.S_ISREG(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o600
                        or info.st_uid != os.geteuid() or info.st_nlink != 1):
                    raise BackupError("备份文件须为执行用户持有的 0600 普通文件，且只有一个链接")
                member = "/".join(path)
                files[member] = fingerprint(info)
                if archive is not None:
                    entry = tarfile.TarInfo(member)
                    entry.size, entry.mode, entry.mtime = info.st_size, 0o600, int(info.st_mtime)
                    archive.addfile(entry, source)
                    if fingerprint(os.fstat(source.fileno())) != files[member]:
                        raise BackupError("归档期间交付状态变化，请重试")


def archive_state(state, ciphertext, certificate):
    command = ["openssl", "cms", "-encrypt", "-binary", "-stream", "-aes-256-gcm",
               "-outform", "DER", "-out", str(ciphertext), str(certificate)]
    collected, readback = {}, {}
    with private_directory(state) as directory:
        with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) as encrypt:
            with (encrypt.stdin as stream, gzip.GzipFile(fileobj=stream, mode="wb", compresslevel=1, mtime=0) as compressed,
                  tarfile.open(fileobj=compressed, mode="w|") as archive):
                collect(directory, (), collected, archive)
            if encrypt.wait() != 0:
                raise BackupError("交付归档加密失败")
        collect(directory, (), readback)
    if KEY not in collected or collected[KEY][2] == 0:
        raise BackupError("签发私钥文件缺失或为空")
    if collected != readback:
        raise BackupError("归档期间交付状态变化，请重试")
    return collected


def run_step(command, failure):
    try:
        subprocess.run(command, check=True, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except (OSError, subprocess.SubprocessError):
        raise BackupError(failure) from None


def stream_digest(stream):
    digest = hashlib.sha256()
    while chunk := stream.read(CHUNK):
        digest.update(chunk)
    return digest.hexdigest()


def file_digest(path):
    with path.open("rb") as stream:
        return stream_digest(stream)


def remote_digest(rclone, destination):
    with subprocess.Popen([*rclone, "cat", destination], stdin=subprocess.DEVNULL,
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as download:
        digest = stream_digest(download.stdout)
        if download.wait() != 0:
            raise BackupError("异地对象回读失败")
    return digest


def extract_state(plaintext, staged):
    restored = set()
    staged.mkdir(mode=0o700)
    with tarfile.open(plaintext, "r:gz") as archive:
        for member in archive:
            parts = member.name.split("/")
            if (entry_kind(parts) != "file" or member.type not in (tarfile.REGTYPE, tarfile.AREGTYPE)
                    or member.name in restored):
                raise BackupError("归档包含未知、重复或非普通文件成员")
            path = staged.joinpath(*parts)
            path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            with archive.extractfile(member) as source, path.open("xb") as target:
                shutil.copyfileobj(source, target, CHUNK)
            restored.add(member.name)
    if KEY not in restored or (staged / KEY).stat().st_size == 0:
        raise BackupError("归档缺少签发私钥")
    return restored


def check_restricted_file(path, allow_systemd=False):
    info = path.lstat()
    mode = stat.S_IMODE(info.st_mode)
    credentials = os.environ.get("CREDENTIALS_DIRECTORY")
    owned = info.st_uid == os.geteuid() and mode in (0o400, 0o600)
    # systemd 可以通过只读 ACL 提供 root 持有的凭据副本。
    managed = (allow_systemd and credentials and path == Path(credentials) / "rclone.conf"
               and info.st_uid == 0 and mode == 0o440)
    if not stat.S_ISREG(info.st_mode) or not (owned or managed):
        raise BackupError("凭证文件须为受限普通文件")


def backup(args, work, rclone, name):
    ciphertext = work / name
    destination = f"{args.remote}/{name}"
    files = archive_state(args.state_dir, ciphertext, args.certificate)
    checksum = file_digest(ciphertext)
    run_step([*rclone, "copyto", str(ciphertext), destination, "--immutable"], "异地上传失败")
    if remote_digest(rclone, destination) != checksum:
        raise BackupError("异地密文 SHA-256 不匹配")
    return checksum, files


def restore(args, work, rclone, name):
    ciphertext, plaintext, staged = work / name, work / "restore.tar.gz", work / "staged"
    run_step([*rclone, "copyto", f"{args.remote}/{name}", str(ciphertext)], "异地下载失败")
    checksum = file_digest(ciphertext)
    if checksum != args.sha256:
        raise BackupError("异地密文 SHA-256 不匹配")
    run_step(["openssl", "cms", "-decrypt", "-binary", "-inform", "DER", "-in", str(ciphertext),
              "-recip", str(args.certificate), "-inkey", str(args.key), "-out", str(plaintext)], "归档解密或认证失败")
    files = extract_state(plaintext, staged)
    target = args.scratch / args.restore_name
    try:
        target.mkdir(mode=0o700)
    except FileExistsError:
        raise BackupError("恢复目录已存在") from None
    try:
        staged.rename(target)
    except OSError:
        target.rmdir()
        raise
    return checksum, files


def parse_args(argv):
    parser = argparse.ArgumentParser(description=__doc__)
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--scratch", type=Path, required=True)
    common.add_argument("--certificate", type=Path, required=True)
    common.add_argument("--rclone-config", type=Path, required=True)
    common.add_argument("--remote", required=True)
    commands = parser.add_subparsers(dest="mode", required=True)
    backup_parser = commands.add_parser("backup", parents=[common])
    backup_parser.add_argument("--state-dir", type=Path, required=True)
    restore_parser = commands.add_parser("restore", parents=[common])
    restore_parser.add_argument("--object", required=True)
    restore_parser.add_argument("--sha256", required=True)
    restore_parser.add_argument("--key", type=Path, required=True)
    restore_parser.add_argument("--restore-name", default="restored")
    return parser.parse_args(argv)


def main(argv=None):
    args = parse_args(argv)
    os.umask(0o077)
    try:
        if os.geteuid() == 0:
            raise BackupError("请以交付状态目录的非 root 属主运行")
        if not REMOTE.fullmatch(args.remote):
            raise BackupError("异地目标须使用 delivery-state 专用前缀")
        if args.mode == "backup":
            if args.scratch.resolve().is_relative_to(args.state_dir.resolve()):
                raise BackupError("工作目录须独立于交付状态目录")
            name = datetime.datetime.now(datetime.timezone.utc).strftime("delivery-state-%Y%m%dT%H%M%S%fZ.cms")
        else:
            if (not OBJECT.fullmatch(args.object) or not DIGEST.fullmatch(args.sha256)
                    or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}", args.restore_name)):
                raise BackupError("恢复需要有效的交付归档名、独立 SHA-256 和恢复目录名")
            check_restricted_file(args.key)
            name = args.object
        check_restricted_file(args.rclone_config, allow_systemd=args.mode == "backup")
        rclone = ["rclone", "--config", str(args.rclone_config)]
        with private_directory(args.scratch), tempfile.TemporaryDirectory(dir=args.scratch) as directory:
            task = backup if args.mode == "backup" else restore
            checksum, files = task(args, Path(directory), rclone, name)
        print(json.dumps({"status": "ok", "mode": args.mode, "object": name, "sha256": checksum,
                          "files": len(files), "licenses": sum(name.startswith("licenses/") for name in files)}))
        return 0
    except BackupError as error:
        print(str(error), file=sys.stderr)
    except (OSError, EOFError, ValueError, subprocess.SubprocessError, tarfile.TarError, zlib.error):
        print("交付状态备份或恢复失败，请核对文件权限、归档和异地连接", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
