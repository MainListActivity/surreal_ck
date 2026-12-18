#!/usr/bin/env python3
"""月度备份可恢复演练（只读）：异地归档解密 + 独立重解析行数统计 + 偏差报告。

设计约束：
- 在本机（macOS/Linux）跑，不碰生产：只从 R2 读最新 surrealdb-*.cms，全程管道流式
  处理——明文任何时候都不落盘（rclone cat → openssl cms 解密 → 内存流式解析）。
- 私钥路径只作为参数传入；脚本绝不打印密钥/证书内容，stderr 不带密钥路径以外的
  任何密钥材料。
- 行数统计复用现有备份链路的同一个解析器（surrealdb-tikv-transfer 的
  count_export_rows_stream），与备份导出统计口径逐字节一致。
- 输出：每库行数/表数、与归档 manifest 内部一致性核对、与生产行数快照（可选）
  的偏差表。

依赖：rclone（brew install rclone）、OpenSSL 3.x（macOS 自带 LibreSSL 不支持
-stream 加密链路——brew install openssl 后用 --openssl /opt/homebrew/opt/openssl/bin/openssl）。
"""

import argparse
import importlib.util
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tarfile
import tempfile

DEPLOY = Path(__file__).resolve().parent.parent / "deploy"
spec = importlib.util.spec_from_file_location("transfer", DEPLOY / "surrealdb-tikv-transfer.py")
transfer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(transfer)

OBJECT = re.compile(r"surrealdb-[0-9]{8}T[0-9]{12}Z\.cms")
MEMBER = re.compile(r"[0-9]+\.import\.surql")


def fail(stage, detail):
    raise RuntimeError(f"{stage}: {detail}")


def preflight_openssl(openssl, certificate, key, scratch):
    """用真实证书私钥做 cms 加解密往返自检。

    失败几乎一定是 LibreSSL（macOS 自带）——错误里直接给出 brew 解法，
    避免在几百 MB 下载后才发现。
    """
    probe = scratch / "probe.bin"
    probe.write_bytes(b"restore-drill-probe\n")
    encrypted = scratch / "probe.cms"
    try:
        subprocess.run([openssl, "cms", "-encrypt", "-binary", "-stream", "-aes-256-gcm",
                        "-outform", "DER", "-in", str(probe), "-out", str(encrypted),
                        str(certificate)],
                       check=True, capture_output=True)
        back = subprocess.run([openssl, "cms", "-decrypt", "-binary", "-inform", "DER",
                               "-in", str(encrypted), "-recip", str(certificate),
                               "-inkey", str(key)],
                              check=True, capture_output=True)
    except subprocess.CalledProcessError as error:
        fail("openssl 自检",
             f"exit {error.returncode}——macOS 自带 LibreSSL 不支持此链路；"
             "brew install openssl 后传 --openssl /opt/homebrew/opt/openssl/bin/openssl")
    if back.stdout != probe.read_bytes():
        fail("openssl 自检", "往返内容不一致——证书与私钥不匹配或 cms 实现不兼容")


def latest_object(rclone, rclone_config, remote):
    listing = subprocess.run([rclone, "--config", str(rclone_config), "lsf", remote],
                             capture_output=True, text=True)
    if listing.returncode != 0:
        fail("rclone 列举", listing.stderr.strip()[:200] or "remote 不可达或配置无效")
    names = sorted(n for n in listing.stdout.split() if OBJECT.fullmatch(n.strip()))
    if not names:
        fail("rclone 列举", f"{remote} 下没有 surrealdb-*.cms 归档")
    return names[-1]


def normalize_production_rows(data):
    """接受生产行数快照（sck-rowcount-snapshot snap 的输出），统一成 {"ns/db": {"table": n}}。

    快照格式 {"counts": {"ns/db/table": n}}；凭据与采集方式见 scripts/deploy/sck-rowcount-snapshot.py。
    """
    counts = data.get("counts", data)
    flat = {}
    for key, value in counts.items():
        if not isinstance(value, (int, float)):
            continue
        parts = key.split("/", 2)
        if len(parts) == 3:
            ns, db, table = parts
            flat.setdefault(f"{ns}/{db}", {})[table] = int(value)
    return flat


def main():
    parser = argparse.ArgumentParser(description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--rclone-config", required=True, type=Path)
    parser.add_argument("--remote", required=True, help="受限异地 rclone remote:bucket/prefix")
    parser.add_argument("--certificate", required=True, type=Path)
    parser.add_argument("--key", required=True, type=Path)
    parser.add_argument("--object", help="归档名（默认最新）")
    parser.add_argument("--production-rows", type=Path, help="生产行数快照 JSON（可选）")
    parser.add_argument("--openssl", default="openssl")
    parser.add_argument("--rclone", default="rclone")
    parser.add_argument("--output", type=Path, help="报告 JSON 落盘路径（可选，默认只打印）")
    args = parser.parse_args()
    os.umask(0o077)

    for path, label in ((args.rclone_config, "rclone 配置"), (args.certificate, "证书"), (args.key, "私钥")):
        if not path.is_file():
            raise SystemExit(f"{label}不存在：{path}")
    transfer.private_artifact(args.key)
    if not re.fullmatch(r"[A-Za-z0-9_-]+:[A-Za-z0-9_/-]+", args.remote):
        raise SystemExit("异地路径无效")

    started = __import__("time").monotonic()
    with tempfile.TemporaryDirectory(prefix="sck-restore-drill-") as temporary:
        scratch = Path(temporary)
        preflight_openssl(args.openssl, args.certificate, args.key, scratch)
        name = args.object or latest_object(args.rclone, args.rclone_config, args.remote)
        if not OBJECT.fullmatch(name):
            raise SystemExit("归档名无效")
        source = f"{args.remote.rstrip('/')}/{name}"

        # 全程管道：rclone cat → openssl cms 解密 → tarfile 流式。明文不落盘。
        download = subprocess.Popen([args.rclone, "--config", str(args.rclone_config),
                                     "cat", source],
                                    stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        decrypt = subprocess.Popen([args.openssl, "cms", "-decrypt", "-binary", "-inform", "DER",
                                    "-recip", str(args.certificate), "-inkey", str(args.key)],
                                   stdin=download.stdout, stdout=subprocess.PIPE,
                                   stderr=subprocess.DEVNULL)
        download.stdout.close()

        manifest = None
        databases = {}
        bytes_in = 0
        try:
            with tarfile.open(fileobj=decrypt.stdout, mode="r|gz") as tar:
                for member in tar:
                    if not member.isfile():
                        continue
                    if member.name == transfer.MANIFEST:
                        with tar.extractfile(member) as stream:
                            manifest = json.loads(stream.read())
                    elif MEMBER.fullmatch(member.name):
                        with tar.extractfile(member) as stream:
                            counts = transfer.count_export_rows_stream(stream)
                        databases[int(member.name.split(".")[0])] = counts
                        bytes_in += member.size
                    else:
                        fail("归档结构", f"意外成员 {member.name}")
        except (tarfile.TarError, EOFError, json.JSONDecodeError) as error:
            fail("解密解析", str(error)[:200])
        finally:
            decrypt.stdout.close()

        download_rc = download.wait()
        decrypt_rc = decrypt.wait()
        if decrypt_rc != 0:
            fail("openssl 解密", f"exit {decrypt_rc}——私钥不匹配或归档损坏")
        if download_rc != 0:
            fail("rclone 下载", f"exit {download_rc}")

    if manifest is None:
        fail("归档结构", "缺少 transfer.json")
    if manifest.get("version") not in (1, 2):
        fail("归档结构", "不支持的数据包版本")

    # 库名 ↔ file_index 映射：artifacts 与 catalog 枚举同序紧凑排列。
    artifacts = manifest.get("artifacts", [])
    catalog_entries = []
    for ns, nsmeta in sorted(manifest["catalog"]["namespaces"].items()):
        for db in sorted(nsmeta.get("databases", {})):
            catalog_entries.append((ns, db))
    report_dbs = []
    mismatches = []
    total_rows = 0
    for position, artifact in enumerate(artifacts):
        ns, db = catalog_entries[position]
        file_index = artifact["file_index"]
        counted = databases.get(file_index)
        if counted is None:
            mismatches.append({"db": f"{ns}/{db}", "issue": "归档缺少导入文件"})
            continue
        rows = sum(counted.values())
        total_rows += rows
        # 内部一致性：manifest 在备份时按同一解析器统计过——独立重统计必须逐表一致。
        expected = manifest["catalog"]["namespaces"][ns]["databases"][db].get("counts", {})
        consistent = counted == expected
        if not consistent:
            mismatches.append({"db": f"{ns}/{db}", "issue": "重解析行数与 manifest 不一致——归档可能被篡改或损坏"})
        report_dbs.append({
            "db": f"{ns}/{db}", "rows": rows, "tables": len(counted),
            "manifest_consistent": consistent,
        })

    comparison = []
    if args.production_rows:
        snapshot = json.loads(args.production_rows.read_text())
        if snapshot.get("errors"):
            print(f"警告：生产快照含 {len(snapshot['errors'])} 项采集错误——对比结果可能缺库缺表",
                  file=sys.stderr)
        production = normalize_production_rows(snapshot)
        backed = {entry["db"]: entry["rows"] for entry in report_dbs}
        for db in sorted(set(backed) | set(production)):
            prod_rows = sum(production.get(db, {}).values())
            backup_rows = backed.get(db)
            if backup_rows is None:
                comparison.append({"db": db, "backup_rows": None, "production_rows": prod_rows,
                                   "issue": "备份缺库"})
            else:
                diff = prod_rows - backup_rows
                pct = round(diff / backup_rows * 100, 2) if backup_rows else (0.0 if diff == 0 else 100.0)
                comparison.append({"db": db, "backup_rows": backup_rows,
                                   "production_rows": prod_rows, "diff": diff, "diff_pct": pct})
    missing_files = len([m for m in mismatches if "缺少" in m["issue"]])
    verdict = "pass" if not mismatches else "fail"
    report = {
        "status": verdict,
        "object": name,
        "databases": report_dbs,
        "total_rows": total_rows,
        "manifest_mismatches": mismatches,
        "production_comparison": comparison or None,
        "plaintext_on_disk": False,
        "seconds": round(__import__("time").monotonic() - started, 2),
        "note": "生产偏差含备份后的自然增长，评估重点是缺库、负偏差和量级异常",
    }
    text = json.dumps(report, ensure_ascii=False, indent=2)
    print(text)
    if args.output:
        args.output.write_text(text + "\n")
    if missing_files or mismatches:
        sys.exit(1)


if __name__ == "__main__":
    try:
        main()
    except RuntimeError as error:
        sys.exit(str(error))
    except (OSError, KeyError, ValueError, TypeError, subprocess.SubprocessError) as error:
        sys.exit(f"演练失败：{str(error)[:200]}")
