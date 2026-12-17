#!/usr/bin/env python3
"""每周试导入：生产导出流逐库送进一次性隔离实例，验证「能否导入」本身。

安全约束（维护者裁定）：
- 不用备份解密私钥、不碰异地归档——导出与每日备份同一段代码（surrealdb-tikv-transfer）
- 隔离实例 memory 存储、只听回环独立端口、一次性密码、--rm 停容器即消失，不写磁盘
- 不用 REMOVE NAMESPACE——结束直接停容器；启动前确认端口非生产、实例为空，否则中止
- 与备份/维护互斥：指定 systemd 单元活动或栅栏文件存在则跳过并记录
- 资源限死：--cpus/--memory 硬限，内存按导出大小伸缩；逐库限速
"""
import argparse
import base64
import importlib.util
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request
import urllib.error

HERE = Path(__file__).parent
_LIB_CANDIDATES = [HERE / "surrealdb-tikv-transfer.py",
                   HERE.parent / "surrealdb-tikv-transfer.py",
                   Path("/opt/surreal-ck-backup/surrealdb-tikv-transfer.py")]
_lib = next((c for c in _LIB_CANDIDATES if c.is_file()), None)
if _lib is None:
    raise SystemExit("找不到 surrealdb-tikv-transfer.py——与试导入脚本装在同一目录")
spec = importlib.util.spec_from_file_location("transfer", _lib)
transfer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(transfer)
upgrade = transfer.upgrade

PROD_FORBID_NOTE = "目标端口在生产端口清单内——中止"


def sql_query(endpoint, user, password, q, ns=None, db=None, timeout=30):
    headers = {"Accept": "application/json",
               "Authorization": "Basic " + base64.b64encode(f"{user}:{password}".encode()).decode()}
    if ns:
        headers["Surreal-NS"] = ns
    if db:
        headers["Surreal-DB"] = db
    req = urllib.request.Request(endpoint.rstrip("/") + "/sql", data=q.encode(), headers=headers, method="POST")
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read())


def sanitize_error(text):
    """从引擎错误文本中只抽取 表/字段/期望类型——记录值、主键等真实数据一律丢弃。
    抽取不到就什么都不留。"""
    out = {}
    t = text if isinstance(text, str) else str(text)
    m = re.search(r"field `([^`]+)` of `([^`:]+)[^`]*`: Expected `([^`]+)`", t)
    if m:
        out["field"], out["table"], out["expected"] = m.group(1), m.group(2), m.group(3)
        return out
    m = re.search(r"[Ff]ound field '([^']+)'.*table '([^']+)'", t)
    if m:
        out["field"], out["table"] = m.group(1), m.group(2)
        return out
    m = re.search(r"Expected `([^`]+)`", t)
    if m:
        out["expected"] = m.group(1)
    return out


def assert_no_data_leak(text):
    """导出内容里的行数据绝不应出现在报告/日志。调用方负责与导出原文比对。"""
    return text


def split_statements(data):
    """按深度0分号切语句，字符串/注释感知。返回语句字节列表。"""
    stmts, cur, depth, in_str, i, n = [], bytearray(), 0, None, 0, len(data)
    in_line_comment = False
    while i < n:
        ch = data[i:i+1]
        if in_line_comment:
            cur += ch
            if ch == b"\n":
                in_line_comment = False
            i += 1
            continue
        if in_str:
            cur += ch
            if ch == b"\\":
                if i + 1 < n:
                    cur += data[i+1:i+2]
                i += 2
                continue
            if ch == in_str:
                in_str = None
            i += 1
            continue
        if ch == b"-" and data[i:i+2] == b"--":
            in_line_comment = True
            cur += ch
            i += 1
            continue
        if ch in (b"'", b'"'):
            in_str = ch
            cur += ch
            i += 1
            continue
        if ch in (b"[", b"{"):
            depth += 1
        elif ch in (b"]", b"}"):
            depth -= 1
        if ch == b";" and depth == 0:
            stmts.append(bytes(cur).strip())
            cur = bytearray()
            i += 1
            continue
        cur += ch
        i += 1
    if cur.strip():
        stmts.append(bytes(cur).strip())
    # 导出文件的注释行粘附在后续语句前——逐条剥离前导注释与空行，而不是整条丢弃
    out = []
    for x in stmts:
        lines = [ln for ln in x.split(b"\n") if ln.strip() and not ln.strip().startswith(b"--")]
        body = b"\n".join(lines).strip()
        if body:
            out.append(body)
    return out


def classify_error(text):
    t = text.lower()
    if "coerce" in t or "inexact" in t or ("type" in t and "expected" in t):
        return "schema-type"
    if "found field" in t or "no such field" in t:
        return "schema-unknown-field"
    if "permission" in t:
        return "permission"
    if "timeout" in t or "deadline" in t:
        return "timeout"
    if "parse" in t or "expected" in t:
        return "parse"
    return "other"


def container(args, name, port, password, mem_mb):
    """起一次性隔离实例（tmpfs 存储、回环、资源限死）。"""
    subprocess.run(["podman", "rm", "-f", name], capture_output=True)
    cmd = ["podman", "run", "--rm", "-d", "--name", name,
           "--network", "host" if args.host_network else "bridge",
           "--memory", f"{mem_mb}m", "--memory-swap", f"{mem_mb}m", "--cpus", str(args.cpus)]
    if not args.host_network:
        cmd += ["-p", f"127.0.0.1:{port}:8000"]
    # 存储走容器内 tmpfs，不落磁盘，容器消失即消失。tmpfs 给内存上限的一半，
    # 余量留给进程本身；rocksdb 实际用量远小于导出体积。
    cmd += ["--tmpfs", f"/data:rw,size={max(256, mem_mb // 2)}m"]
    cmd += [args.image, "start", "rocksdb:///data/db", "--log", "warn", "--no-banner",
            "--bind", f"127.0.0.1:{port}" if args.host_network else "0.0.0.0:8000",
            "--no-defaults", "--user", "trial", "--pass", password]
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode != 0:
        raise RuntimeError(f"隔离实例启动失败：{r.stderr[-200:]}")


def wait_health(url, timeout=60):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            with urllib.request.urlopen(url + "/health", timeout=3) as r:
                if r.status == 200:
                    return True
        except Exception:
            pass
        time.sleep(1)
    return False


def trial_db(args, ns, db, ddl, workdir):
    """单库试导入。返回结果 dict。"""
    result = {"db": f"{ns}/{db}", "status": "unknown"}
    raw = workdir / "export.surql"
    restore = workdir / "import.surql"
    # 逐库自洽导出——与每日备份同一代码路径
    auth = (args.user, args.password)
    try:
        meta, _access = transfer.export_db_stable(args.endpoint, auth, ns, db, ddl, raw, restore)
    except FileNotFoundError:
        result.update(status="skipped", reason="导出期间库被删除")
        return result
    except Exception as e:
        result.update(status="export-failed", category=classify_error(str(e)), **sanitize_error(str(e)))
        return result
    size_mb = max(1, restore.stat().st_size // (1024 * 1024) + 1)
    mem_mb = min(4096, max(512, size_mb * 4))
    # 安全：端口非生产清单
    if args.trial_port in args.prod_ports:
        raise RuntimeError(PROD_FORBID_NOTE)
    password = secrets.token_hex(16)
    name = f"sck-trial-{os.getpid()}"
    container(args, name, args.trial_port, password, mem_mb)
    trial_ep = f"http://127.0.0.1:{args.trial_port}"
    try:
        if not wait_health(trial_ep):
            result.update(status="instance-unhealthy")
            return result
        # 实例必须为空
        root = sql_query(trial_ep, "trial", password, "INFO FOR ROOT")[0]["result"]
        if root.get("namespaces"):
            result.update(status="aborted", reason="隔离实例非空——中止本库")
            return result
        # 建库（USE NS 自动建库问题在此是预期行为：显式建 ns/db）
        sql_query(trial_ep, "trial", password, f"DEFINE NAMESPACE {upgrade.identifier(ns)};")
        sql_query(trial_ep, "trial", password, f"DEFINE DATABASE {upgrade.identifier(db)};", ns=ns)
        # 先用真实 /import 路径整灌（与恢复同款）
        auth_trial = ("trial", password)
        logpath = restore.with_name(restore.name + ".import.stderr.log")
        logpath.unlink(missing_ok=True)
        try:
            upgrade.http_transfer(trial_ep, auth_trial, ns, db, restore, importing=True)
            # 语句无错不等于行数正确——逐表与导出内容统计核对
            expect = transfer.count_export_rows(restore)
            info = sql_query(trial_ep, "trial", password, "INFO FOR DATABASE", ns=ns, db=db)[0]["result"]
            tables = info.get("tables", {})
            actual = upgrade.database_counts(trial_ep, auth_trial, ns, db, tables)
            mismatch = {t: {"export": expect.get(t, 0), "import": actual.get(t, 0)}
                        for t in set(expect) | set(actual)
                        if expect.get(t, 0) != actual.get(t, 0)}
            if mismatch:
                result.update(status="count-mismatch", tables=sorted(mismatch)[:20],
                              mismatch_count=len(mismatch))
                return result
            result.update(status="ok", bytes=restore.stat().st_size,
                          rows=sum(expect.values()), tables=len(expect))
            return result
        except Exception as bulk_err:
            result["bulk_error_category"] = classify_error(str(bulk_err))
        # 整灌半途失败会留下部分状态——换新实例再回放，否则全是 already-exists 噪声
        subprocess.run(["podman", "rm", "-f", name], capture_output=True)
        container(args, name, args.trial_port, password, mem_mb)
        if not wait_health(trial_ep):
            result.update(status="instance-unhealthy")
            return result
        sql_query(trial_ep, "trial", password, f"DEFINE NAMESPACE {upgrade.identifier(ns)};")
        sql_query(trial_ep, "trial", password, f"DEFINE DATABASE {upgrade.identifier(db)};", ns=ns)
        # 逐条回放定位：报语句序号+错误类别，不中止整轮
        stmts = split_statements(restore.read_bytes())
        failures = []
        for idx, stmt in enumerate(stmts):
            if stmt.startswith(b"--"):
                continue
            try:
                res = sql_query(trial_ep, "trial", password, stmt.decode("utf-8", "replace"), ns=ns, db=db)
                bad = [x for x in res if x["status"] != "OK"]
                if bad:
                    err = str(bad[0].get("result", ""))
                    failures.append({"stmt": idx, "category": classify_error(err), **sanitize_error(err)})
            except Exception as e:
                failures.append({"stmt": idx, "category": classify_error(str(e)), **sanitize_error(str(e))})
        result.update(status="import-failed", failures=failures[:20], failure_count=len(failures))
        return result
    finally:
        subprocess.run(["podman", "rm", "-f", name], capture_output=True)


def unit_active(unit):
    r = subprocess.run(["systemctl", "is-active", unit], capture_output=True, text=True)
    return r.stdout.strip() in ("active", "activating")


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--endpoint", required=True)
    ap.add_argument("--credentials", required=True, type=Path)
    ap.add_argument("--scratch", required=True, type=Path)
    ap.add_argument("--image", required=True, help="与生产运行实例相同的镜像 digest 引用")
    ap.add_argument("--trial-port", type=int, default=19300)
    ap.add_argument("--prod-ports", type=int, nargs="*", default=[8000, 8080, 18000, 18001, 18002, 18003])
    ap.add_argument("--db-pause", type=float, default=10.0, help="库间限速秒（默认 10）")
    ap.add_argument("--cpus", type=float, default=0.5)
    ap.add_argument("--skip-if-active", nargs="*", default=["surrealdb-offsite-backup.service"])
    ap.add_argument("--fence-file", default="/etc/surreal-ck/maintenance-fence.active")
    ap.add_argument("--report", type=Path)
    ap.add_argument("--host-network", action="store_true", help="容器 host 网络（演练机/生产 podman 3.4 常用）")
    ap.add_argument("--min-free-mb", type=int, default=1024, help="tmpfs 可用空间低于此值则跳过该库")
    args = ap.parse_args()
    started = time.monotonic()
    # 互斥：备份/维护进行中跳过并记录
    busy = [u for u in args.skip_if_active if unit_active(u)]
    if busy or Path(args.fence_file).exists():
        out = {"status": "skipped", "reason": f"互斥：{busy} 活动或栅栏文件存在"}
        print(json.dumps(out))
        if args.report:
            args.report.write_text(json.dumps(out))
        return
    creds = json.loads(args.credentials.read_text())
    args.user, args.password = creds["user"], creds["password"]
    if args.trial_port in args.prod_ports:
        raise SystemExit(PROD_FORBID_NOTE)
    # 导出流只能落 tmpfs（systemd RuntimeDirectory 即 /run 下 tmpfs）——不回退磁盘
    fstype = subprocess.run(["stat", "-f", "-c", "%T", str(args.scratch)],
                            capture_output=True, text=True).stdout.strip()
    if fstype != "tmpfs":
        raise SystemExit(f"暂存目录不在 tmpfs 上（{fstype}）——明文导出不得写磁盘，中止")
    root = sql_query(args.endpoint, args.user, args.password, "INFO FOR ROOT")[0]["result"]
    report = {"status": "ok", "dbs": [], "started": time.time()}
    failures = 0
    for ns in root["namespaces"]:
        nsinfo = sql_query(args.endpoint, args.user, args.password, "INFO FOR NAMESPACE", ns=ns)[0]["result"]
        for db, ddl in sorted(nsinfo.get("databases", {}).items()):
            # 运行途中备份/维护开始：剩余库全部停下记录，不与备份争导出负载
            busy = [u for u in args.skip_if_active if unit_active(u)]
            if busy or Path(args.fence_file).exists():
                report["dbs"].append({"db": f"{ns}/{db}", "status": "deferred",
                                      "reason": "备份或维护开始——剩余库顺延下周"})
                report["mutex_stopped"] = True
                print(json.dumps(report["dbs"][-1], ensure_ascii=False))
                break
            # tmpfs 空间不足跳过该库，绝不回退磁盘
            free_mb = shutil.disk_usage(args.scratch).free // (1024 * 1024)
            if free_mb < args.min_free_mb:
                r = {"db": f"{ns}/{db}", "status": "skipped",
                     "reason": f"tmpfs 可用 {free_mb}MB 低于下限 {args.min_free_mb}MB"}
                report["dbs"].append(r)
                print(json.dumps(r, ensure_ascii=False))
                continue
            # 枚举后被删的库：执行前复核存在，消失则归档跳过
            if db not in sql_query(args.endpoint, args.user, args.password, "INFO FOR NAMESPACE", ns=ns)[0]["result"].get("databases", {}):
                continue
            with tempfile.TemporaryDirectory(dir=args.scratch) as td:
                r = trial_db(args, ns, db, ddl, Path(td))
            report["dbs"].append(r)
            if r["status"] not in ("ok", "skipped"):
                failures += 1
            print(json.dumps(r, ensure_ascii=False))
            time.sleep(args.db_pause)
        if report.get("mutex_stopped"):
            break
    report["seconds"] = round(time.monotonic() - started, 1)
    report["failure_count"] = failures
    report["status"] = "ok" if failures == 0 else "failures"
    if args.report:
        args.report.write_text(json.dumps(report, ensure_ascii=False, indent=1))
    print(json.dumps({"status": report["status"], "dbs": len(report["dbs"]),
                      "failures": failures, "seconds": report["seconds"]}))
    sys.exit(1 if failures else 0)


if __name__ == "__main__":
    main()
