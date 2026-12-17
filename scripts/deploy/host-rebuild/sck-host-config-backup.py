#!/usr/bin/env python3
"""主机配置加密备份：白名单打包重建必需文件，CMS 加密多接收者，管道传输明文不落盘。

模式：
  backup       白名单打包→加密→上传异地独立前缀→回读校验→回执
  restore      解密归档，列出清单或按 --only 选择性恢复（恢复属主/权限）
  drift-check  只报路径：白名单缺失文件 + 扫描目录中未登记的新增文件
"""
import argparse
import datetime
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
import time

OBJECT = re.compile(r"host-config-[0-9]{8}T[0-9]{6}Z\.cms")
DIGEST = re.compile(r"[a-f0-9]{64}")


def run_pipe(commands, input_path=None):
    """把多条命令连成管道执行，任一失败即抛。明文不落地：tar→openssl→rclone rcat。"""
    procs = []
    stdin = open(input_path, "rb") if input_path else subprocess.DEVNULL
    prev = stdin
    try:
        for i, cmd in enumerate(commands):
            last = i == len(commands) - 1
            p = subprocess.Popen(cmd, stdin=prev, stdout=subprocess.PIPE if not last else subprocess.PIPE,
                                 stderr=subprocess.DEVNULL)
            if prev not in (stdin, subprocess.DEVNULL) and hasattr(prev, "close") and prev is not stdin:
                prev.close()
            procs.append(p)
            prev = p.stdout
        out = procs[-1].communicate()[0]
        for p in procs:
            if p.wait() != 0:
                raise RuntimeError(f"管道命令失败：{p.args[0]}")
        return out
    finally:
        if input_path and stdin:
            stdin.close()


def sha256_stream(stream):
    digest = hashlib.sha256()
    while chunk := stream.read(1024 * 1024):
        digest.update(chunk)
    return digest.hexdigest()


def load_whitelist(path):
    """白名单：每行一个绝对路径。`?` 前缀=有则备份（缺失不失败）；否则必需（缺失拒绝）。
    不用通配符——新增文件靠 drift-check 提醒后人工补充。"""
    entries = []  # (path, required)
    for line in Path(path).read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        required = True
        if line.startswith("?"):
            required = False
            line = line[1:].strip()
        if not line.startswith("/") or ".." in line.split("/") or "*" in line:
            raise RuntimeError(f"白名单路径非法：{line}")
        entries.append((line, required))
    if not entries:
        raise RuntimeError("白名单为空")
    return entries


def collect(entries):
    """返回 (files, missing_required, missing_optional)。只收普通文件；符号链接解析目标。"""
    files, missing_required, missing_optional = [], [], []
    for raw, required in entries:
        p = Path(raw)
        if not p.exists() and not p.is_symlink():
            (missing_required if required else missing_optional).append(raw)
            continue
        st = p.lstat()
        if stat.S_ISLNK(st.st_mode):
            target = os.path.realpath(p)
            if not Path(target).is_file():
                (missing_required if required else missing_optional).append(raw)
                continue
            st = Path(target).stat()
            files.append((raw, target, st))
        elif stat.S_ISREG(st.st_mode):
            files.append((raw, raw, st))
        else:
            raise RuntimeError(f"白名单项不是普通文件：{raw}")
    return files, missing_required, missing_optional


END_MARKER_NAME = "END-OF-ARCHIVE"


def write_member(tar, arcname, data, mode, uid, gid, mtime=0):
    import io
    ti = tarfile.TarInfo(arcname)
    ti.size = len(data)
    ti.mode = mode
    ti.uid, ti.gid = uid, gid
    ti.mtime = int(mtime)
    tar.addfile(ti, io.BytesIO(data))


def cmd_backup(args):
    import grp
    import pwd
    entries = load_whitelist(args.whitelist)
    files, missing_required, missing_optional = collect(entries)
    missing = missing_required + missing_optional
    if missing_required and not args.allow_missing:
        print(json.dumps({"status": "error", "missing_required": missing_required}), file=sys.stderr)
        raise SystemExit("必需文件缺失——核对后重试或显式 --allow-missing")
    if missing_optional:
        print(json.dumps({"note": "optional_missing", "paths": missing_optional}))
    started = time.monotonic()
    certs = list(args.certificate)
    for c in certs:
        if not Path(c).is_file():
            raise RuntimeError(f"接收者证书不可读：{c}")
    name = "host-config-" + datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ") + ".cms"
    dest = args.remote.rstrip("/") + "/" + name
    enc = ["openssl", "cms", "-encrypt", "-binary", "-stream", "-aes-256-gcm", "-outform", "DER"] + [str(c) for c in certs]
    p_enc = subprocess.Popen(enc, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    p_up = subprocess.Popen(["rclone", "--config", str(args.rclone_config), "rcat", dest],
                            stdin=p_enc.stdout, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    p_enc.stdout.close()
    manifest = {}
    error = None
    completed = False
    try:
        with tarfile.open(fileobj=p_enc.stdin, mode="w|") as tar:
            for arcname, real, st in files:
                # 一次打开一次读取：同一份字节既算哈希又进包
                with open(real, "rb") as f:
                    data = f.read(64 * 1024 * 1024 + 1)
                if len(data) > 64 * 1024 * 1024:
                    raise RuntimeError(f"白名单文件超过 64MiB，不属于配置备份范围：{arcname}")
                write_member(tar, arcname.lstrip("/"), data, stat.S_IMODE(st.st_mode),
                             st.st_uid, st.st_gid, st.st_mtime)
                try:
                    uname = pwd.getpwuid(st.st_uid).pw_name
                except KeyError:
                    uname = None
                try:
                    gname = grp.getgrgid(st.st_gid).gr_name
                except KeyError:
                    gname = None
                entry = {"sha256": hashlib.sha256(data).hexdigest(), "mode": stat.S_IMODE(st.st_mode),
                         "uid": st.st_uid, "gid": st.st_gid, "bytes": len(data),
                         "uname": uname, "gname": gname}
                if real != arcname:
                    entry["symlink_target"] = real
                manifest[arcname] = entry
            # manifest 与完整标记在末尾——截断归档必然缺尾
            mjson = json.dumps(manifest, separators=(",", ":")).encode()
            write_member(tar, "manifest.json", mjson, 0o600, 0, 0)
            endrec = json.dumps({"version": 1, "files": len(files),
                                 "manifest_sha256": hashlib.sha256(mjson).hexdigest()},
                                separators=(",", ":")).encode()
            write_member(tar, END_MARKER_NAME, endrec, 0o600, 0, 0)
        completed = True
    except Exception as e:
        error = e
    if not completed:
        # 打包中途出错：立刻终止加密与上传——截断输入会被 openssl 当成正常结尾，
        # 上传出能解密但不完整的归档。杀进程后删除已上传的部分对象。
        for proc in (p_enc, p_up):
            try:
                proc.kill()
            except ProcessLookupError:
                pass
        p_enc.wait()
        p_up.wait()
        subprocess.run(["rclone", "--config", str(args.rclone_config), "deletefile", dest],
                       capture_output=True)
        raise RuntimeError(f"打包中断，部分对象已删除：{error}") from error
    try:
        p_enc.stdin.close()
    except (BrokenPipeError, OSError):
        pass
    rc_up = p_up.wait()
    if p_enc.wait() != 0:
        raise RuntimeError("加密失败")
    if rc_up != 0:
        subprocess.run(["rclone", "--config", str(args.rclone_config), "deletefile", dest],
                       capture_output=True)
        raise RuntimeError("上传失败或中断，部分对象已删除——本次不记成功")
    # 回读校验
    with subprocess.Popen(["rclone", "--config", str(args.rclone_config), "cat", dest],
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as proc:
        digest = hashlib.sha256()
        size = 0
        while chunk := proc.stdout.read(1024 * 1024):
            digest.update(chunk)
            size += len(chunk)
        if proc.wait() != 0:
            raise RuntimeError("异地回读校验失败")
    checksum = digest.hexdigest()
    receipt = dict(version=1, remote=args.remote.rstrip("/"), object=name, bytes=size,
                   sha256=checksum, files=len(files),
                   missing_required=missing_required, missing_optional=missing_optional,
                   seconds=round(time.monotonic() - started, 2))
    if args.receipt_dir:
        args.receipt_dir.mkdir(parents=True, exist_ok=True)
        tmp = args.receipt_dir / f".receipt-{os.getpid()}"
        tmp.write_text(json.dumps(receipt, separators=(",", ":")))
        os.chmod(tmp, 0o640)
        os.link(tmp, args.receipt_dir / (name + ".receipt.json"))
        os.unlink(tmp)
    print(json.dumps({"status": "ok", **receipt}))


def decrypt_stream(args):
    """解密为 stdout 流——明文不落盘。"""
    src = args.remote.rstrip("/") + "/" + args.object if args.remote else args.object
    if args.remote:
        p1 = subprocess.Popen(["rclone", "--config", str(args.rclone_config), "cat", src],
                              stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    else:
        p1 = subprocess.Popen(["cat", src], stdout=subprocess.PIPE)
    dec = ["openssl", "cms", "-decrypt", "-binary", "-inform", "DER",
           "-recip", str(args.certificate[0]), "-inkey", str(args.key)]
    p2 = subprocess.Popen(dec, stdin=p1.stdout, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    p1.stdout.close()
    return p1, p2


def cmd_restore(args):
    import grp
    import pwd
    p1, p2 = decrypt_stream(args)
    # 流式读取：tar 明文只经管道进内存（配置文件体量小），不写盘
    members = {}
    manifest = None
    endrec = None
    truncated = False
    try:
        with tarfile.open(fileobj=p2.stdout, mode="r|") as tar:
            for member in tar:
                if not member.isfile():
                    continue
                data = tar.extractfile(member).read()
                if member.name == "manifest.json":
                    manifest = json.loads(data)
                elif member.name == END_MARKER_NAME:
                    endrec = json.loads(data)
                else:
                    members[member.name] = data
    except (tarfile.ReadError, EOFError, json.JSONDecodeError) as e:
        truncated = True
        err = str(e)
    p2.stdout.close()
    rc = p2.wait()
    p1.wait()
    if rc != 0:
        raise RuntimeError("解密失败——证书/密钥不匹配或归档损坏")
    if truncated:
        raise RuntimeError(f"归档 tar 流不完整或损坏：{err}")
    # 完整结尾标记缺失即拒绝——截断的归档可能解密成功但内容不全
    if endrec is None or manifest is None:
        raise RuntimeError("归档缺少完整结尾标记（END-OF-ARCHIVE/manifest）——拒绝恢复")
    if endrec.get("manifest_sha256") != hashlib.sha256(json.dumps(manifest, separators=(",", ":")).encode()).hexdigest():
        raise RuntimeError("结尾标记与清单哈希不符——拒绝恢复")
    if args.list:
        for arc, meta in sorted(manifest.items()):
            print(f"{arc}  bytes={meta['bytes']}  mode={oct(meta['mode'])}  owner={meta.get('uname')}:{meta.get('gname')}")
        return
    only = set(args.only or [])
    if only:
        unknown = only - set(manifest)
        if unknown:
            raise RuntimeError(f"--only 路径不在归档内：{sorted(unknown)}")
    restored, mismatch = [], []
    for arc, meta in sorted(manifest.items()):
        if only and arc not in only:
            continue
        member_name = arc.lstrip("/")
        data = members.get(member_name)
        if data is None:
            mismatch.append((arc, "归档缺少数据成员"))
            continue
        if hashlib.sha256(data).hexdigest() != meta["sha256"]:
            mismatch.append((arc, "解密后哈希不一致"))
            continue
        target = Path(args.dest or "/") / member_name
        if not args.dry_run:
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
            os.chmod(target, meta["mode"])
            # 按用户名/组名恢复——新机器上编号不同；找不到即报错，绝不按旧编号写
            uname, gname = meta.get("uname"), meta.get("gname")
            if uname is None or gname is None:
                mismatch.append((arc, "归档缺少属主名记录（旧版归档）——拒绝按编号恢复"))
                continue
            try:
                uid = pwd.getpwnam(uname).pw_uid
            except KeyError:
                mismatch.append((arc, f"用户 {uname} 在新机不存在——先建服务账户再恢复"))
                continue
            try:
                gid = grp.getgrnam(gname).gr_gid
            except KeyError:
                mismatch.append((arc, f"组 {gname} 在新机不存在——先建服务账户再恢复"))
                continue
            try:
                os.chown(target, uid, gid)
            except PermissionError:
                mismatch.append((arc, "属主恢复需要 root"))
                continue
        restored.append(arc)
    print(json.dumps({"status": "error" if mismatch else "ok", "restored": restored,
                      "mismatch": mismatch, "dry_run": bool(args.dry_run)}))
    if mismatch:
        raise SystemExit(1)


# 历史备份/切换残留文件名模式——忽略，只报数量不逐条列
HISTORICAL_PATTERNS = (
    ".bak", ".before-", ".pre-", ".rolledback-", ".new-",
)

def is_historical(name):
    if name.endswith(".bak"):
        return True
    base = name
    return any(tag in base for tag in HISTORICAL_PATTERNS)

def cmd_drift(args):
    entries = load_whitelist(args.whitelist)
    files, missing_required, missing_optional = collect(entries)
    known = {path for path, _req in entries}
    new_paths, historical = [], 0
    for scan in (args.scan_dir or []):
        root = Path(scan)
        if not root.is_dir():
            continue
        for p in sorted(root.rglob("*")):
            if p.is_file() or p.is_symlink():
                s = str(p)
                if s in known or any(s.startswith(k.rstrip("*")) for k in known if k.endswith("*")):
                    continue
                if is_historical(p.name):
                    historical += 1
                    continue
                new_paths.append(s)
    # missing_required 影响退出码；missing_optional（标 ? 的有则备份文件）只列出不影响
    print(json.dumps({"status": "ok" if not missing_required and not new_paths else "drift",
                      "missing": missing_required, "missing_optional": missing_optional,
                      "unregistered": new_paths, "historical_ignored": historical}))
    if missing_required or new_paths:
        raise SystemExit(1)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("backup", "restore", "drift-check"))
    parser.add_argument("--whitelist", required=True)
    parser.add_argument("--scratch", required=True, type=Path)
    parser.add_argument("--certificate", action="append", type=Path,
                        help="接收者证书，可多次（多接收者加密；restore 时用解密证书）")
    parser.add_argument("--key", type=Path, help="restore 解密私钥")
    parser.add_argument("--rclone-config", type=Path)
    parser.add_argument("--remote", help="rclone remote:bucket/prefix")
    parser.add_argument("--receipt-dir", type=Path)
    parser.add_argument("--object", help="restore 归档名或本地路径")
    parser.add_argument("--only", action="append", help="只恢复指定归档路径（可多次）")
    parser.add_argument("--dest", help="恢复根（默认 /）")
    parser.add_argument("--list", action="store_true", help="只列清单不恢复")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--allow-missing", action="store_true")
    parser.add_argument("--scan-dir", action="append", help="drift-check 扫描目录（可多次）")
    args = parser.parse_args()
    os.umask(0o077)
    if args.mode == "backup":
        for req in ("certificate", "rclone_config", "remote"):
            if not getattr(args, req):
                raise SystemExit(f"backup 需要 --{req.replace('_','-')}")
        cmd_backup(args)
    elif args.mode == "restore":
        if not args.object or not args.key or not args.certificate:
            raise SystemExit("restore 需要 --object --key --certificate")
        cmd_restore(args)
    else:
        cmd_drift(args)


if __name__ == "__main__":
    main()
