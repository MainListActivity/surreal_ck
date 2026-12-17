#!/usr/bin/env python3
"""加密归档和恢复同版公司 SurrealDB fork 的逻辑数据库备份。"""

import argparse
import datetime
import fcntl
import hashlib
import importlib.util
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
import time

spec = importlib.util.spec_from_file_location("transfer", Path(__file__).with_name("surrealdb-tikv-transfer.py"))
transfer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(transfer)
upgrade = transfer.upgrade

OBJECT = re.compile(r"surrealdb-[0-9]{8}T[0-9]{12}Z\.cms")
DIGEST = re.compile(r"[a-f0-9]{64}")


def registered_viewer():
    # 固定路径、固定单一登记项，不接受 CLI / 环境变量扩展。文件没有凭据。
    path = Path(__file__).resolve().with_name("backup-ns-viewer.allow")
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return False
    try:
        for parent in path.parents:
            info = parent.lstat()
            if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
                raise RuntimeError("只读登记目录不安全")
        info = os.fstat(fd)
        expected = f"main:{transfer.BACKUP_VIEWER}:VIEWER\n".encode("ascii")
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_gid != 0
                or stat.S_IMODE(info.st_mode) != 0o644 or info.st_nlink != 1
                or os.read(fd, len(expected) + 1) != expected):
            raise RuntimeError("只读登记无效")
    finally:
        os.close(fd)
    return True


def run(*command):
    return subprocess.run(command, check=True, stdin=subprocess.DEVNULL,
                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def remote_digest(command, destination):
    with subprocess.Popen([*command, "cat", destination], stdout=subprocess.PIPE,
                          stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL) as process:
        digest = hashlib.sha256()
        while chunk := process.stdout.read(upgrade.TRANSFER_CHUNK):
            digest.update(chunk)
        if process.wait() != 0:
            raise RuntimeError("异地读取校验失败")
        return digest.hexdigest()


def persist_receipt(directory, remote, name, size, checksum):
    """Persist a minimal read-only-monitor receipt only after verified remote readback."""
    if directory.resolve(strict=True) != directory.absolute():
        raise RuntimeError("回执目录不安全")
    fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        info = os.fstat(fd)
        if info.st_uid != os.geteuid() or info.st_mode & 0o022:
            raise RuntimeError("回执目录不安全")
        record = dict(version=1, remote=remote.rstrip("/"), object=name, bytes=size, sha256=checksum)
        with tempfile.NamedTemporaryFile(dir=directory, prefix=".receipt-", mode="w", encoding="utf-8") as out:
            os.fchmod(out.fileno(), 0o640)
            json.dump(record, out, separators=(",", ":"))
            out.flush()
            os.fsync(out.fileno())
            os.link(Path(out.name).name, name + ".receipt.json", src_dir_fd=fd, dst_dir_fd=fd,
                    follow_symlinks=False)
            os.fsync(fd)
    finally:
        os.close(fd)


def preserve_import_logs(scratch, bundle, object_name):
    """在临时恢复目录销毁前保留每库 HTTP 导入明细。"""
    preserved = []
    for source in sorted(bundle.glob("*.import.stderr.log")):
        if not source.is_file() or source.is_symlink():
            continue
        fd, target_name = tempfile.mkstemp(dir=scratch, prefix=object_name + ".", suffix="." + source.name)
        with os.fdopen(fd, "wb") as target, source.open("rb") as stream:
            shutil.copyfileobj(stream, target)
        os.chmod(target_name, 0o600)
        preserved.append(Path(target_name).name)
    return preserved


def archive(bundle, output, certificate):
    plaintext = bundle.parent / "backup.tar.gz"
    with tarfile.open(plaintext, "w:gz", compresslevel=1) as tar:
        tar.add(bundle / transfer.MANIFEST, arcname=transfer.MANIFEST)
        for artifact in sorted(bundle.glob("*.import.surql")):
            tar.add(artifact, arcname=artifact.name)
    run("openssl", "cms", "-encrypt", "-binary", "-stream", "-aes-256-gcm",
        "-outform", "DER", "-in", str(plaintext), "-out", str(output), str(certificate))


def unpack(archive_path, bundle, certificate, key):
    plaintext = bundle.parent / "restore.tar"
    run("openssl", "cms", "-decrypt", "-binary", "-inform", "DER", "-in", str(archive_path),
        "-recip", str(certificate), "-inkey", str(key), "-out", str(plaintext))
    bundle.mkdir(mode=0o700)
    with tarfile.open(plaintext, "r:*") as tar:
        for member in tar:
            if not member.isfile() or (member.name != transfer.MANIFEST and
                                       not re.fullmatch(r"[0-9]+\.import\.surql", member.name)):
                raise RuntimeError("归档成员无效")
            with tar.extractfile(member) as source, upgrade.private_file(bundle / member.name) as target:
                while chunk := source.read(1024 * 1024):
                    target.write(chunk)


def credentials(path):
    transfer.private_artifact(path)
    with path.open() as stream:
        values = json.load(stream)
    user, password = values["user"], values["password"]
    if not isinstance(user, str) or not user or not isinstance(password, str) or not password:
        raise RuntimeError("数据库凭证缺失")
    return user, password


def wait_for_approval(approval, timeout):
    """父进程验收门：轮询等待放行文件出现，超时即抛（归档不上传、不落回执）。
    放行文件由编排器在首尾屏障令牌相等且全程 canary 严格拒绝后写入——
    本函数外的任何证据都不能替代它。"""
    deadline = time.monotonic() + timeout
    while not approval.exists():
        if time.monotonic() >= deadline:
            raise RuntimeError(
                f"父进程放行超时（{timeout}s 未见 {approval}）——归档不上传")
        time.sleep(1)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("backup", "restore", "measure"))
    parser.add_argument("--endpoint", required=True)
    parser.add_argument("--backend", choices=("rocksdb", "tikv"), default="rocksdb",
                        help="当前实例的存储后端（默认 rocksdb）")
    parser.add_argument("--git-sha")
    parser.add_argument("--credentials", required=True, type=Path)
    parser.add_argument("--scratch", required=True, type=Path)
    parser.add_argument("--certificate", type=Path)
    parser.add_argument("--rclone-config", type=Path)
    parser.add_argument("--remote", help="受限异地 rclone remote:bucket/prefix")
    parser.add_argument("--receipt-dir", type=Path, help="备份上传并完整回读后落盘回执；恢复不允许")
    parser.add_argument("--object")
    parser.add_argument("--sha256")
    parser.add_argument("--key", type=Path)
    parser.add_argument("--allow-access-key-rotation", action="store_true")
    parser.add_argument("--confirm-fenced-source", action="store_true")
    parser.add_argument("--notify-export-complete", type=Path,
                        help="导出与一致性复核完成后写入该标记文件；编排器据此提前解除围栏（加密/上传在围栏外继续）")
    parser.add_argument("--require-approval", type=Path,
                        help="归档发布必须等待的父进程放行文件：标记写入后轮询等待该文件出现，"
                             "超时/缺席即非零退出——未获放行的归档不上传、不落回执、不打印成功回执")
    parser.add_argument("--approval-timeout", type=float, default=120,
                        help="等待放行的最长秒数（默认 %(default)s）")
    parser.add_argument("--ready-file", type=Path,
                        help="屏障前准备（目录快照）完成后写入的就绪标记；与 --armed-file 成对使用")
    parser.add_argument("--armed-file", type=Path,
                        help="等待编排器写入的屏障武装标记——见到它才开始导出，导出绝不在屏障覆盖外开始")
    parser.add_argument("--database-workers", type=int, default=0,
                        help="并发导出库数（默认用脚本内建值；measure 可用来评估并发档位）")
    parser.add_argument("--confirm-isolated-target", action="store_true")
    args = parser.parse_args()
    started = time.monotonic()
    os.umask(0o077)
    transfer.private_workspace(args.scratch)
    if args.mode == "measure":
        # 测量模式：不建屏障、不上传、不需要异地/加密配置——按备份完全相同的方式
        #（export_bundle：目录快照 → 并发导出+transform → 导出后目录复核）在 scratch
        # 下临时目录跑一次，报告总耗时/字节/每库明细，结束即删（TemporaryDirectory）。
        # 测量无屏障保护，期间若有 DDL 会令目录复核失败——这不是错误，重测即可。
        user_pass = credentials(args.credentials)
        workers = args.database_workers or transfer.MAX_DATABASE_WORKERS
        with tempfile.TemporaryDirectory(dir=args.scratch) as temporary:
            bundle = Path(temporary) / "bundle"
            export_started = time.monotonic()
            result = transfer.export_bundle(args.endpoint.rstrip("/"), user_pass, bundle,
                                            allow_backup_viewer=registered_viewer(), workers=workers)
            seconds = time.monotonic() - export_started
            total_bytes = sum(f.stat().st_size for f in bundle.glob("*.import.surql"))
            print(json.dumps({"status": "ok", "mode": "measure", "databases": result["databases"],
                              "namespaces": result["namespaces"], "workers": workers,
                              "export_seconds": round(seconds, 2), "bytes": total_bytes,
                              "in_barrier_seconds": result.get("in_barrier_seconds"),
                              "phase_seconds": result.get("phase_seconds"),
                              "note": "in_barrier_seconds 是真实备份的写暂停预测（握手后只有导出+复核在屏障内），"
                                      "须低于硬上限 20s；export_seconds 含屏障前快照不计入。临时文件已删除"}))
        return
    for required_arg in ("git_sha", "certificate", "rclone_config", "remote"):
        if getattr(args, required_arg) is None:
            raise SystemExit(f"{args.mode} 模式需要 --{required_arg.replace('_', '-')}")
    transfer.private_artifact(args.rclone_config)
    if not re.fullmatch(r"[a-f0-9]{40}", args.git_sha):
        raise RuntimeError("需要 fork 完整 Git SHA")
    if not re.fullmatch(r"[A-Za-z0-9_-]+:[A-Za-z0-9_/-]+", args.remote):
        raise RuntimeError("异地路径无效")
    if args.mode == "backup" and not args.confirm_fenced_source:
        raise RuntimeError("备份要求已有写围栏覆盖全部数据库写入者")
    if args.mode == "restore":
        if args.receipt_dir is not None:
            raise RuntimeError("恢复不能写备份回执")
        if not args.confirm_isolated_target or not args.key or not OBJECT.fullmatch(args.object or "") or not DIGEST.fullmatch(args.sha256 or ""):
            raise RuntimeError("恢复需要隔离目标、归档名、独立 SHA256 和解密密钥")
        transfer.private_artifact(args.key)
    endpoint = args.endpoint.rstrip("/")
    with (args.scratch / ".surrealdb-backup.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        transfer.check_server(endpoint, args.backend, args.git_sha)
        auth = credentials(args.credentials)
        with tempfile.TemporaryDirectory(dir=args.scratch) as temporary:
            work = Path(temporary)
            bundle = work / "bundle"
            name = args.object or datetime.datetime.now(datetime.timezone.utc).strftime("surrealdb-%Y%m%dT%H%M%S%fZ.cms")
            if not OBJECT.fullmatch(name):
                raise RuntimeError("归档名无效")
            file = work / name
            destination = f"{args.remote.rstrip('/')}/{name}"
            command = ["rclone", "--config", str(args.rclone_config)]
            if args.mode == "backup":
                if args.receipt_dir is not None and (args.receipt_dir.resolve() == args.scratch.resolve() or
                                                     args.receipt_dir.resolve().is_relative_to(args.scratch.resolve())):
                    raise RuntimeError("回执不得写入备份临时目录")
                result = transfer.export_bundle(endpoint, auth, bundle, allow_backup_viewer=registered_viewer(),
                                                workers=args.database_workers or transfer.MAX_DATABASE_WORKERS,
                                                ready_file=args.ready_file, armed_file=args.armed_file)
                if args.notify_export_complete:
                    # 标记写入必须是原子且不含敏感内容：恢复点一致性由导出后目录复核保证，
                    # 编排器看到标记即可解除围栏，加密与上传在围栏外完成。
                    marker = args.notify_export_complete
                    with upgrade.private_file(marker) as handle:
                        handle.write(b"export-complete\n")
                if args.require_approval is not None:
                    # 父进程验收门：归档一致性证据（首尾令牌相等 + 全程 canary 严格拒绝）
                    # 由编排器核验后才写放行文件。本进程写完标记后不得自行发布——
                    # 无放行即无上传、无回执：证据链未闭合的归档永远不到异地。
                    wait_for_approval(args.require_approval, args.approval_timeout)
                archive(bundle, file, args.certificate)
                checksum = upgrade.digest(file)
                run(*command, "copyto", str(file), destination, "--immutable")
                if remote_digest(command, destination) != checksum:
                    raise RuntimeError("异地对象校验失败")
                if args.receipt_dir is not None:
                    persist_receipt(args.receipt_dir, args.remote, name, file.stat().st_size, checksum)
            else:
                run(*command, "copyto", destination, str(file))
                checksum = upgrade.digest(file)
                if checksum != args.sha256:
                    raise RuntimeError("归档校验失败")
                unpack(file, bundle, args.certificate, args.key)
                try:
                    result = transfer.restore_bundle(endpoint, auth, bundle, args.allow_access_key_rotation)
                except Exception as error:
                    preserved = preserve_import_logs(args.scratch, bundle, name)
                    if preserved:
                        raise RuntimeError(f"{error}；导入明细已保存在 scratch：{', '.join(preserved)}") from error
                    raise
            print(json.dumps({"status": "ok", "mode": args.mode, "object": name, "sha256": checksum,
                              "backend": args.backend, "fork_sha": args.git_sha,
                              "seconds": round(time.monotonic() - started, 2), **result}))


if __name__ == "__main__":
    try:
        main()
    except RuntimeError as error:
        sys.exit(str(error))
    except (OSError, KeyError, ValueError, TypeError, subprocess.SubprocessError, tarfile.TarError):
        sys.exit("备份或恢复失败；核查受限配置、远端状态与目标实例")
