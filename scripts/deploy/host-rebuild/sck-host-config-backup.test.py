#!/usr/bin/env python3
"""sck-host-config-backup 合成文件测试：缺文件、上传中断、证书错误、解密后逐文件哈希一致。"""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

HERE = Path(__file__).parent
SCRIPT = HERE / "sck-host-config-backup.py"
PASS = 0
FAIL = 0


def check(name, cond, detail=""):
    global PASS, FAIL
    if cond:
        PASS += 1
        print(f"  PASS {name}")
    else:
        FAIL += 1
        print(f"  FAIL {name} {detail}")


def run(args, **kw):
    return subprocess.run([sys.executable, str(SCRIPT), *args],
                          capture_output=True, text=True, timeout=120, **kw)


class Fixture:
    def __init__(self, root):
        self.root = Path(root)
        self.etc = self.root / "etc"
        self.etc.mkdir(parents=True)
        (self.etc / "server.env").write_text("SECRET=abc123\n")
        os.chmod(self.etc / "server.env", 0o600)
        (self.etc / "caddyfile").write_text("example {\n}\n")
        (self.etc / "extra-new-file").write_text("unregistered\n")
        self.scratch = self.root / "scratch"
        self.scratch.mkdir()
        os.chmod(self.scratch, 0o700)
        self.vault = self.root / "vault"
        self.vault.mkdir()
        self.rclone = self.root / "rclone.conf"
        self.rclone.write_text("[offsite]\ntype = local\n")
        self.cert = self.root / "cert.pem"
        self.key = self.root / "key.pem"
        subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-keyout", str(self.key),
                        "-out", str(self.cert), "-days", "1", "-nodes", "-subj", "/CN=test"],
                       check=True, capture_output=True)
        self.cert2 = self.root / "cert2.pem"
        self.key2 = self.root / "key2.pem"
        subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-keyout", str(self.key2),
                        "-out", str(self.cert2), "-days", "1", "-nodes", "-subj", "/CN=test2"],
                       check=True, capture_output=True)
        self.wl = self.root / "whitelist.txt"
        self.whitelist_text = f"{self.etc}/server.env\n{self.etc}/caddyfile\n"
        self.wl.write_text(self.whitelist_text)

    def backup_args(self, extra=()):
        return ["backup", "--whitelist", str(self.wl), "--scratch", str(self.scratch),
                "--certificate", str(self.cert), "--rclone-config", str(self.rclone),
                "--remote", f"offsite:{self.vault}/host-config", *extra]

    def restore_args(self, objpath, extra=()):
        return ["restore", "--whitelist", str(self.wl), "--scratch", str(self.scratch),
                "--certificate", str(self.cert), "--key", str(self.key),
                "--object", str(objpath), *extra]


def test_backup_restore_roundtrip(fx):
    print("backup+restore 往返（含多接收者、逐文件哈希、属主权限）")
    r = run(fx.backup_args(extra=["--certificate", str(fx.cert2)]))
    check("backup 退出 0", r.returncode == 0, r.stderr[-200:])
    out = json.loads(r.stdout.strip().splitlines()[-1])
    check("回执状态 ok", out.get("status") == "ok")
    check("files=2", out.get("files") == 2)
    obj = fx.vault / "host-config" / out["object"]
    check("归档在异地前缀", obj.is_file())
    # 第二接收者也能解密（多接收者实证）
    r2 = run(["restore", "--whitelist", str(fx.wl), "--scratch", str(fx.scratch),
              "--certificate", str(fx.cert2), "--key", str(fx.key2),
              "--object", str(obj), "--list"])
    check("第二接收者可解密列清单", r2.returncode == 0 and "server.env" in r2.stdout, r2.stderr[-150:])
    # 完整恢复到 dest
    dest = fx.root / "restore-dest"
    r3 = run(fx.restore_args(obj, extra=["--dest", str(dest)]))
    check("restore 退出 0", r3.returncode == 0, r3.stderr[-200:])
    restored = dest / str(fx.etc).lstrip("/") / "server.env"
    check("文件恢复", restored.is_file())
    if restored.is_file():
        src_hash = hashlib.sha256((fx.etc / "server.env").read_bytes()).hexdigest()
        dst_hash = hashlib.sha256(restored.read_bytes()).hexdigest()
        check("逐文件哈希一致", src_hash == dst_hash)
        check("权限恢复 600", oct(restored.stat().st_mode & 0o777) == "0o600")
    # --only 选择性恢复
    dest2 = fx.root / "restore-only"
    r4 = run(fx.restore_args(obj, extra=["--dest", str(dest2), "--only", f"{fx.etc}/caddyfile"]))
    only_caddy = dest2 / str(fx.etc).lstrip("/") / "caddyfile"
    only_server = dest2 / str(fx.etc).lstrip("/") / "server.env"
    check("--only 只恢复指定文件", only_caddy.is_file() and not only_server.exists())


def test_missing_file(fx):
    print("缺文件")
    wl = fx.root / "wl-missing.txt"
    wl.write_text(fx.whitelist_text + f"{fx.etc}/nonexistent.env\n")
    r = run(["backup", "--whitelist", str(wl), "--scratch", str(fx.scratch),
             "--certificate", str(fx.cert), "--rclone-config", str(fx.rclone),
             "--remote", f"offsite:{fx.vault}/host-config"])
    check("缺文件拒绝备份", r.returncode != 0 and "缺失" in r.stderr)
    r2 = run(["backup", "--whitelist", str(wl), "--scratch", str(fx.scratch),
              "--certificate", str(fx.cert), "--rclone-config", str(fx.rclone),
              "--remote", f"offsite:{fx.vault}/host-config", "--allow-missing"])
    check("--allow-missing 放行并记录", r2.returncode == 0 and "nonexistent" in r2.stdout)


def test_wrong_cert(fx):
    print("证书错误")
    objdir = fx.vault / "host-config"
    objs = list(objdir.glob("*.cms"))
    if not objs:
        run(fx.backup_args())
        objs = list(objdir.glob("*.cms"))
    # 用 cert2 的密钥配 cert 的证书（不匹配）解密
    r = run(["restore", "--whitelist", str(fx.wl), "--scratch", str(fx.scratch),
             "--certificate", str(fx.cert), "--key", str(fx.key2),
             "--object", str(objs[0]), "--list"])
    check("错误密钥解密失败", r.returncode != 0, r.stderr[-120:])


def test_upload_interrupted(fx):
    print("上传中断")
    # rclone 指向不存在的 remote 类型配置——上传必然失败
    bad = fx.root / "rclone-bad.conf"
    bad.write_text("[offsite]\ntype = local\n")
    r = run(["backup", "--whitelist", str(fx.wl), "--scratch", str(fx.scratch),
             "--certificate", str(fx.cert), "--rclone-config", str(bad),
             "--remote", "offsite:/proc/1/mem/host-config"])
    check("上传失败非零退出", r.returncode != 0)
    check("不记成功", "status" not in r.stdout or '"ok"' not in r.stdout)


def test_drift(fx):
    print("漂移检查")
    r = run(["drift-check", "--whitelist", str(fx.wl), "--scratch", str(fx.scratch),
             "--scan-dir", str(fx.etc)])
    out = json.loads(r.stdout)
    check("未登记文件被报告", any("extra-new-file" in p for p in out.get("unregistered", [])), r.stdout[-150:])
    check("漂移时非零退出", r.returncode != 0)
    # 登记后无漂移
    wl2 = fx.root / "wl-full.txt"
    wl2.write_text(fx.whitelist_text + f"{fx.etc}/extra-new-file\n")
    r2 = run(["drift-check", "--whitelist", str(wl2), "--scratch", str(fx.scratch),
              "--scan-dir", str(fx.etc)])
    check("全登记后零漂移退出 0", r2.returncode == 0, r2.stdout[-120:])


def test_midpack_error(fx):
    print("打包中途出错（文件消失引发读取失败）")
    # 白名单含一个打包时会被删的文件——通过符号链接+并发删除难以稳定复现，
    # 改用不可读文件：权限 000，root 以外用户读不到。测试进程非 root 时可靠触发。
    wl = fx.root / "wl-midpack.txt"
    bad = fx.etc / "midpack.env"
    bad.write_text("x")
    os.chmod(bad, 0o000)
    wl.write_text(fx.whitelist_text + f"{bad}\n")
    before = set((fx.vault / "host-config").glob("*.cms")) if (fx.vault / "host-config").exists() else set()
    r = run(["backup", "--whitelist", str(wl), "--scratch", str(fx.scratch),
             "--certificate", str(fx.cert), "--rclone-config", str(fx.rclone),
             "--remote", f"offsite:{fx.vault}/host-config"])
    after = set((fx.vault / "host-config").glob("*.cms")) if (fx.vault / "host-config").exists() else set()
    new_objs = after - before
    if os.geteuid() == 0:
        check("root 下跳过（000 可读）", True)
    else:
        check("中途出错非零退出", r.returncode != 0)
        check("不留下新的部分对象", len(new_objs) == 0, str(new_objs))
        check("错误信息含删除说明", "已删除" in r.stderr or "中断" in r.stderr, r.stderr[-150:])
    os.chmod(bad, 0o600)


def test_incomplete_archive_rejected(fx):
    print("截断归档拒绝恢复")
    objdir = fx.vault / "host-config"
    objs = sorted(objdir.glob("*.cms"))
    if not objs:
        run(fx.backup_args())
        objs = sorted(objdir.glob("*.cms"))
    # 截断归档：能开始解密但缺结尾标记——手工造：取完整归档解密后截断再加密代价高，
    # 直接验证「缺 END 标记的 tar」：构造无尾标记 tar 加密
    import io, tarfile
    buf = fx.root / "trunc.tar"
    with tarfile.open(buf, "w") as tar:
        data = b"SECRET=x\n"
        ti = tarfile.TarInfo(str(fx.etc).lstrip("/") + "/server.env")
        ti.size = len(data)
        tar.addfile(ti, io.BytesIO(data))
    trunc_cms = fx.root / "trunc.cms"
    subprocess.run(["openssl", "cms", "-encrypt", "-binary", "-stream", "-aes-256-gcm",
                    "-outform", "DER", "-in", str(buf), "-out", str(trunc_cms), str(fx.cert)],
                   check=True, capture_output=True)
    r = run(["restore", "--whitelist", str(fx.wl), "--scratch", str(fx.scratch),
             "--certificate", str(fx.cert), "--key", str(fx.key),
             "--object", str(trunc_cms), "--list"])
    check("缺结尾标记拒绝", r.returncode != 0 and "结尾标记" in r.stderr, r.stderr[-150:])


def test_optional_whitelist(fx):
    print("必需/可选分级")
    wl = fx.root / "wl-opt.txt"
    wl.write_text(fx.whitelist_text + f"?{fx.etc}/not-exist-optional\n{fx.etc}/not-exist-required\n")
    r = run(["backup", "--whitelist", str(wl), "--scratch", str(fx.scratch),
             "--certificate", str(fx.cert), "--rclone-config", str(fx.rclone),
             "--remote", f"offsite:{fx.vault}/host-config"])
    check("必需缺失仍拒绝", r.returncode != 0)
    wl2 = fx.root / "wl-opt2.txt"
    wl2.write_text(fx.whitelist_text + f"?{fx.etc}/not-exist-optional\n")
    r2 = run(["backup", "--whitelist", str(wl2), "--scratch", str(fx.scratch),
              "--certificate", str(fx.cert), "--rclone-config", str(fx.rclone),
              "--remote", f"offsite:{fx.vault}/host-config"])
    check("可选缺失放行", r2.returncode == 0, r2.stderr[-120:])




def test_drift_optional_historical(fx):
    print("漂移：可选缺失不阻塞 + 历史备份模式计数")
    scan = fx.root / "driftscan"
    scan.mkdir()
    (scan / "keep.conf").write_text("x")
    for name in ("keep.conf.bak", "a.before-2026", "b.rolledback-1", "c.new-2",
                 "d.pre-3", "e.bak-4", "f.bak.5"):
        (scan / name).write_text("x")
    wl = fx.root / "wl-drift2.txt"
    wl.write_text(f"{scan}/keep.conf\n?{scan}/optional-missing.conf\n")
    args = ["drift-check", "--whitelist", str(wl), "--scratch", str(fx.scratch),
            "--scan-dir", str(scan)]
    r = run(args)
    rep = json.loads(r.stdout.strip().splitlines()[-1])
    check("可选缺失不影响退出码", r.returncode == 0, r.stdout[-200:])
    check("可选缺失仍列出", rep["missing_optional"] == [f"{scan}/optional-missing.conf"])
    check("历史模式计数 7", rep["historical_ignored"] == 7, str(rep))
    check("无未登记", rep["unregistered"] == [])
    # 真未登记文件仍 drift
    (scan / "brand-new.conf").write_text("x")
    r2 = run(args)
    rep2 = json.loads(r2.stdout.strip().splitlines()[-1])
    check("真未登记仍 drift", r2.returncode != 0 and rep2["unregistered"] == [f"{scan}/brand-new.conf"])


def main():
    with tempfile.TemporaryDirectory() as td:
        fx = Fixture(td)
        test_backup_restore_roundtrip(fx)
        test_missing_file(fx)
        test_wrong_cert(fx)
        test_upload_interrupted(fx)
        test_drift(fx)
        test_midpack_error(fx)
        test_incomplete_archive_rejected(fx)
        test_optional_whitelist(fx)
        test_drift_optional_historical(fx)
    print(f"\n{PASS} pass {FAIL} fail")
    
if __name__ == "__main__":
    main()
    sys.exit(1 if FAIL else 0)
