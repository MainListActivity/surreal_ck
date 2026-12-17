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
    """白名单：每行一个绝对路径（文件）。# 注释。不存在即 error 级记录，不中止。"""
    entries = []
    for line in Path(path).read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        if not line.startswith("/") or ".." in line.split("/"):
            raise RuntimeError(f"白名单路径非法：{line}")
        entries.append(line)
    if not entries:
        raise RuntimeError("白名单为空")
    return entries


def collect(entries):
    """返回 (files, missing)：files 为 (path, stat) 列表，只收普通文件，拒绝符号链接逃逸。"""
    files, missing = [], []
    for raw in entries:
        p = Path(raw)
        if not p.exists() and not p.is_symlink():
            missing.append(raw)
            continue
        st = p.lstat()
        if stat.S_ISLNK(st.st_mode):
            target = os.path.realpath(p)
            if not Path(target).is_file():
                missing.append(raw)
                continue
            st = Path(target).stat()
            files.append((raw, target, st))
        elif stat.S_ISREG(st.st_mode):
            files.append((raw, raw, st))
        else:
            raise RuntimeError(f"白名单项不是普通文件：{raw}")
    return files, missing


def build_manifest(files):
    manifest = {}
    for arcname, real, st in files:
        with open(real, "rb") as f:
            digest = sha256_stream(f)
        manifest[arcname] = {
            "sha256": digest, "mode": stat.S_IMODE(st.st_mode),
            "uid": st.st_uid, "gid": st.st_gid, "bytes": st.st_size,
        }
        if real != arcname:
            manifest[arcname]["symlink_target"] = real
    return manifest


def cmd_backup(args):
    entries = load_whitelist(args.whitelist)
    files, missing = collect(entries)
    if missing:
        print(json.dumps({"status": "error", "missing": missing}), file=sys.stderr)
        if not args.allow_missing:
            raise SystemExit("白名单文件缺失——核对后重试或显式 --allow-missing")
    manifest = build_manifest(files)
    started = time.monotonic()
    certs = list(args.certificate)
    for c in certs:
        if not Path(c).is_file():
            raise RuntimeError(f"接收者证书不可读：{c}")
    name = "host-config-" + datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ") + ".cms"
    dest = args.remote.rstrip("/") + "/" + name
    # 严格管道化：tar 流 → openssl cms 加密 → rclone rcat，明文密文都不落盘。
    enc = ["openssl", "cms", "-encrypt", "-binary", "-stream", "-aes-256-gcm", "-outform", "DER"] + [str(c) for c in certs]
    p_enc = subprocess.Popen(enc, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    p_up = subprocess.Popen(["rclone", "--config", str(args.rclone_config), "rcat", dest],
                            stdin=p_enc.stdout, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    p_enc.stdout.close()
    import io
    with tarfile.open(fileobj=p_enc.stdin, mode="w|") as tar:
        mjson = json.dumps(manifest, separators=(",", ":")).encode()
        info = tarfile.TarInfo("manifest.json")
        info.size = len(mjson)
        info.mode = 0o600
        tar.addfile(info, io.BytesIO(mjson))
        for arcname, real, st in files:
            ti = tar.gettarinfo(real, arcname=arcname.lstrip("/"))
            ti.uid, ti.gid = st.st_uid, st.st_gid
            ti.mode = stat.S_IMODE(st.st_mode)
            with open(real, "rb") as f:
                tar.addfile(ti, f)
    p_enc.stdin.close()
    rc_up = p_up.wait()
    if p_enc.wait() != 0:
        raise RuntimeError("加密失败")
    if rc_up != 0:
        raise RuntimeError("上传失败或中断——本次不记成功")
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
                   sha256=checksum, files=len(files), missing=missing,
                   seconds=round(time.monotonic() - started, 2))
    if args.receipt_dir:
        args.receipt_dir.mkdir(parents=True, exist_ok=True)
        tmp = args.receipt_dir / f".receipt-{os.getpid()}"
        tmp.write_text(json.dumps(receipt, separators=(",", ":")))
        os.chmod(tmp, 0o640)
        os.link(tmp, args.receipt_dir / (name + ".receipt.json"))
        os.unlink(tmp)
    print(json.dumps({"status": "ok", **receipt}))


def decrypt_to_tar(args, workdir):
    src = args.remote.rstrip("/") + "/" + args.object if args.remote else args.object
    tarpath = Path(workdir) / "config.tar"
    if args.remote:
        p1 = subprocess.Popen(["rclone", "--config", str(args.rclone_config), "cat", src],
                              stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    else:
        p1 = subprocess.Popen(["cat", src], stdout=subprocess.PIPE)
    dec = ["openssl", "cms", "-decrypt", "-binary", "-inform", "DER",
           "-recip", str(args.certificate[0]), "-inkey", str(args.key), "-out", str(tarpath)]
    p2 = subprocess.Popen(dec, stdin=p1.stdout, stderr=subprocess.DEVNULL)
    p1.stdout.close()
    rc = p2.wait()
    p1.wait()
    if rc != 0 or not tarpath.is_file():
        raise RuntimeError("解密失败——证书/密钥不匹配或归档损坏")
    return tarpath


def cmd_restore(args):
    with tempfile.TemporaryDirectory(dir=args.scratch) as td:
        tarpath = decrypt_to_tar(args, td)
        with tarfile.open(tarpath) as tar:
            members = {m.name: m for m in tar if m.isfile()}
            manifest = json.loads(tar.extractfile("manifest.json").read())
            if args.list:
                for arc, meta in sorted(manifest.items()):
                    print(f"{arc}  bytes={meta['bytes']}  mode={oct(meta['mode'])}  uid={meta['uid']} gid={meta['gid']}")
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
                if member_name not in members:
                    mismatch.append((arc, "归档缺少数据成员"))
                    continue
                data = tar.extractfile(member_name).read()
                if hashlib.sha256(data).hexdigest() != meta["sha256"]:
                    mismatch.append((arc, "解密后哈希不一致"))
                    continue
                target = Path(args.dest or "/") / member_name
                if not args.dry_run:
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_bytes(data)
                    os.chmod(target, meta["mode"])
                    try:
                        os.chown(target, meta["uid"], meta["gid"])
                    except PermissionError:
                        mismatch.append((arc, "属主恢复需要 root"))
                        continue
                restored.append(arc)
            print(json.dumps({"status": "error" if mismatch else "ok", "restored": restored,
                              "mismatch": mismatch, "dry_run": bool(args.dry_run)}))
            if mismatch:
                raise SystemExit(1)


def cmd_drift(args):
    entries = load_whitelist(args.whitelist)
    files, missing = collect(entries)
    known = set(entries)
    new_paths = []
    for scan in (args.scan_dir or []):
        root = Path(scan)
        if not root.is_dir():
            continue
        for p in sorted(root.rglob("*")):
            if p.is_file() or p.is_symlink():
                s = str(p)
                if s not in known and not any(s.startswith(k.rstrip("*")) for k in known if k.endswith("*")):
                    new_paths.append(s)
    print(json.dumps({"status": "ok" if not missing and not new_paths else "drift",
                      "missing": missing, "unregistered": new_paths}))
    if missing or new_paths:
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
