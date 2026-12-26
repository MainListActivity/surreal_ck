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
import atexit
import base64
import errno
import signal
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


def sanitize_detail(text, limit=300):
    """错误原文脱敏：反引号/单双引号包裹的内容（可能含记录值、键、表名外数据）
    一律置换为占位，保留错误结构（类别、数字、技术 token）。截断防爆报告。"""
    t = text if isinstance(text, str) else str(text)
    t = re.sub(r"`[^`]*`", "`‹…›`", t)
    t = re.sub(r"'[^']*'", "'‹…›'", t)
    t = re.sub(r'"[^"]*"', '"‹…›"', t)
    t = re.sub(r"\s+", " ", t).strip()
    return t[:limit]


def assert_no_data_leak(text):
    """导出内容里的行数据绝不应出现在报告/日志。调用方负责与导出原文比对。"""
    return text


def cgroup_headroom_mb():
    """本进程所在 cgroup v2 的内存余量（MB）。systemd scope/service 的 MemoryMax 即此。
    /sys/fs/cgroup 根目录是根 cgroup——必须按 /proc/self/cgroup 解析自己的路径。"""
    try:
        rel = Path("/proc/self/cgroup").read_text().strip().split(":")[-1]
        base = Path("/sys/fs/cgroup") / rel.lstrip("/")
        raw_max = (base / "memory.max").read_text().strip()
        if raw_max == "max":
            return None
        cur = int((base / "memory.current").read_text().strip())
        return max(0, (int(raw_max) - cur) // (1024 * 1024))
    except Exception:
        return None


def free_space_mb(scratch):
    """暂存目录还能写多少 MB。内存盘写入计入服务 cgroup，两者取小值，留 128MB 进程余量。"""
    free = shutil.disk_usage(scratch).free // (1024 * 1024)
    headroom = cgroup_headroom_mb()
    return free if headroom is None else min(free, max(0, headroom - 128))


def host_available_mb():
    match = re.search(r"^MemAvailable:\s+(\d+) kB", Path("/proc/meminfo").read_text(), re.M)
    return int(match[1]) // 1024


def memory_shortage(args):
    """启动前核对：内存盘上限与各进程合计不超过服务上限，主机可用内存还要给生产留足余量。
    返回不能运行的原因；可以运行返回 None。"""
    disk = shutil.disk_usage(args.scratch).total // (1024 * 1024)
    planned = disk + args.tikv_mem_mb + args.pd_mem_mb + args.instance_mem_mb
    limit = cgroup_headroom_mb()
    if limit is not None and planned > limit:
        return f"内存盘 {disk}MB 与各进程合计 {planned}MB，超过服务可用上限 {limit}MB"
    available = host_available_mb()
    if available < planned + args.host_reserve_mb:
        return f"主机可用内存 {available}MB，低于本次最多占用 {planned}MB 加生产预留 {args.host_reserve_mb}MB"
    return None


def import_need_mb(size_mb):
    """导出完成后还需要的空间：TiKV 数据约两倍，核对用的二次导出在转换时同时存两份。"""
    return size_mb * 4 + 256


def is_space_error(error, scratch):
    while error is not None:
        if getattr(error, "errno", None) == errno.ENOSPC or "No space left" in str(error):
            return True
        error = error.__cause__ or error.__context__
    # TiKV 或数据库自己写满时只返回笼统错误，以现场剩余判断。
    return free_space_mb(scratch) < 64


def space_short(result, args, stage, size_mb, need_mb=None):
    """写明写满或预计不够的步骤、当时的导出大小与剩余，供调用方清场重试。"""
    free = free_space_mb(args.scratch)
    need = f"，需要 {need_mb}MB" if need_mb else ""
    result.update(status="space-short", stage=stage, size_mb=size_mb, free_mb=free,
                  reason=f"tmpfs 空间不足：{stage}时剩余 {free}MB{need}，导出 {size_mb}MB")
    return result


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


iter_statements = upgrade.iter_statements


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


def container(args, name, port, password):
    """起一次性隔离实例（tikv 后端、回环、资源限死）。
    数据全部落在本次运行的临时 tikv 集群（其自身存于 tmpfs）——rocksdb 后端
    在累计约 130MB 导入量处存在服务端死锁（三路对照+磁盘/tmpfs 双环境实证），
    且生产恢复路径本来就是 TiKV，演练必须测同一个后端。"""
    subprocess.run(["podman", "rm", "-f", name], capture_output=True)
    cmd = ["podman", "run", "--rm", "-d", "--name", name,
           "--network", "host",
           "--memory", f"{args.instance_mem_mb}m", "--memory-swap", f"{args.instance_mem_mb}m",
           "--cpus", str(args.cpus)]
    # 镜像声明 VOLUME /data 与 /logs——不显式覆盖则每次起容器各泄漏一个匿名卷
    # （生产已积累 30 个）。/data 在 tikv 架构下根本不用，16MB 占位即可。
    cmd += ["--tmpfs", "/logs:rw,size=16m", "--tmpfs", "/data:rw,size=16m"]
    # 与生产 drop-in 相同的非敏感运行参数（native-quota-release-cutover runbook 记载）——
    # 缺 GRPC_MAX_DECODING 时 tikv 客户端 4MB 上限会让含大值的库导出/重导出失败
    # （生产实证 company/main 单值 5.7MB），演练必须测生产同参数路径。
    # encoding 同样必须提：单值 >4MB 的写入经单个 mutation 提交，encoding
    # 超限即「commit outcome unknown」（演练机因果实证 4194304 失败/16MB 成功）。
    # 注意：生产 drop-in 模板只见 decoding——encoding 是否在生产 env-file 里
    # 设置未知，若未设则生产恢复路径对 >4MB 单值库同样不可恢复（已报维护者）。
    cmd += ["--env", "SURREAL_VM_QUANTUM=16",
            "--env", "SURREAL_EXPORT_BATCH_SIZE=8",
            "--env", "SURREAL_TIKV_GRPC_MAX_DECODING_MESSAGE_SIZE=16777216",
            "--env", "SURREAL_TIKV_GRPC_MAX_ENCODING_MESSAGE_SIZE=16777216",
            # 单值写入预检默认 8MiB，生产为 16MiB；不同值会把生产能恢复的大值报成失败。
            "--env", "SURREAL_TIKV_MUTATION_SIZE_LIMIT=16777216"]
    cmd += [args.image, "start", f"tikv://127.0.0.1:{args.pd_port}", "--log", "warn", "--no-banner",
            "--bind", f"127.0.0.1:{port}",
            "--no-defaults", "--user", "trial", "--pass", password]
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode != 0:
        raise RuntimeError(f"隔离实例启动失败：{r.stderr[-200:]}")


def start_tikv_cluster(args):
    """起本次运行独享的临时 pd+tikv——二进制直接跑在服务 cgroup 里（天然受
    MemoryMax/CPU 约束、随服务停止被 cgroup 清理），数据目录在 scratch tmpfs，
    回环端口，结束即删，不落持久盘。任何一步失败都杀掉已起的部分并中止。

    不用容器镜像的原因：docker hub 未认证拉取有限流，演练机不能依赖外网配额；
    二进制由安装一次性放置在 /opt（与主机 TiKV 同一供应模式）。"""
    for binary in (args.pd_bin, args.tikv_bin):
        if not Path(binary).is_file():
            raise SystemExit(f"找不到 {binary}——安装时应放置 TiKV 二进制（见 README）")
    cluster_dir = Path(args.scratch) / f"tikv-cluster-{os.getpid()}"
    cluster_dir.mkdir(mode=0o700)
    procs = []
    try:
        pd_log = open(cluster_dir / "pd.log", "wb")
        pd_proc = subprocess.Popen(
            [args.pd_bin, "--name", "trial-pd", "--data-dir", str(cluster_dir / "pd"),
             "--client-urls", f"http://127.0.0.1:{args.pd_port}",
             "--peer-urls", "http://127.0.0.1:24380",
             "--advertise-client-urls", f"http://127.0.0.1:{args.pd_port}",
             "--advertise-peer-urls", "http://127.0.0.1:24380",
             "--initial-cluster", "trial-pd=http://127.0.0.1:24380"],
            stdout=pd_log, stderr=subprocess.STDOUT)
        procs.append(pd_proc)
        deadline = time.monotonic() + 60
        up = False
        while time.monotonic() < deadline:
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{args.pd_port}/pd/api/v1/members", timeout=3) as resp:
                    if resp.status == 200:
                        up = True
                        break
            except Exception:
                pass
            time.sleep(1)
        if not up:
            raise RuntimeError("pd 60 秒未就绪")
        # tikv 内存必须逐项写死小口径——只限 block-cache 不够：memtable 才是大户
        # （默认 write-buffer-size 128MB × max-write-buffer-number 5 × default/write
        # 两个 CF 即 1.28GB，加 block-cache/raftdb/运行时开销，生产实测 RSS 2.42GB
        # 被 cgroup OOM 杀掉）。按下列口径理论峰值：block-cache 256MB + memtable
        # （default 96 + write 96 + lock 32 + raftdb 32）+ 运行时开销 ≈ 700MB 级。
        tikv_conf = cluster_dir / "tikv.toml"
        tikv_conf.write_text(
            "[storage]\n"
            "reserve-space = \"128MB\"\n"
            "[storage.block-cache]\n"
            "capacity = \"256MB\"\n"
            # 与生产相同：默认 8MB 会以 transaction too large 拒绝 8–16MB 的单值，
            # 只放宽数据库侧的 MUTATION_SIZE_LIMIT 不起作用。
            "[raftstore]\n"
            "raft-entry-max-size = \"32MB\"\n"
            "[rocksdb]\n"
            "max-open-files = 1024\n"
            "[rocksdb.defaultcf]\n"
            "write-buffer-size = \"32MB\"\n"
            "max-write-buffer-number = 3\n"
            "[rocksdb.writecf]\n"
            "write-buffer-size = \"32MB\"\n"
            "max-write-buffer-number = 3\n"
            "[rocksdb.lockcf]\n"
            "write-buffer-size = \"16MB\"\n"
            "max-write-buffer-number = 2\n"
            "[raftdb.defaultcf]\n"
            "write-buffer-size = \"16MB\"\n"
            "max-write-buffer-number = 2\n"
        )
        kv_log = open(cluster_dir / "tikv.log", "wb")
        kv_proc = subprocess.Popen(
            [args.tikv_bin,
             "--addr", "127.0.0.1:24160", "--advertise-addr", "127.0.0.1:24160",
             "--status-addr", "127.0.0.1:24180",
             "--pd-endpoints", f"127.0.0.1:{args.pd_port}",
             "--data-dir", str(cluster_dir / "tikv"),
             "--config", str(tikv_conf)],
            stdout=kv_log, stderr=subprocess.STDOUT)
        procs.append(kv_proc)
        deadline = time.monotonic() + 90
        up = False
        while time.monotonic() < deadline:
            if kv_proc.poll() is not None:
                raise RuntimeError(f"tikv 进程退出 rc={kv_proc.returncode}——日志 {cluster_dir}/tikv.log")
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{args.pd_port}/pd/api/v1/stores", timeout=3) as resp:
                    stores = json.loads(resp.read()).get("stores", [])
                    if stores:
                        up = True
                        break
            except Exception:
                pass
            time.sleep(2)
        if not up:
            raise RuntimeError("tikv store 90 秒未注册")
    except Exception:
        for proc in procs:
            proc.kill()
        shutil.rmtree(cluster_dir, ignore_errors=True)
        raise
    return {"procs": procs, "dir": cluster_dir}


def stop_tikv_cluster(cluster):
    for proc in cluster["procs"]:
        try:
            proc.kill()
        except Exception:
            pass
    for proc in cluster["procs"]:
        try:
            proc.wait(timeout=10)
        except Exception:
            pass
    shutil.rmtree(cluster["dir"], ignore_errors=True)




# 引号、反引号与 ⟨⟩ 内的内容整段跳过，只有裸露的小数字面量落入第 1 组。
DECIMAL_LITERAL = re.compile(
    rb"'[^'\\]*(?:\\.[^'\\]*)*'"
    rb'|"[^"\\]*(?:\\.[^"\\]*)*"'
    rb"|`[^`]*`|" + "⟨".encode() + rb".*?" + "⟩".encode()
    + rb"|(?<![\w.])(\d+\.\d+)dec\b", re.DOTALL)


def normalize_decimals(row):
    """去掉小数的尾随零：计算得到的 1001.0dec 重新导入后引擎写成 1001dec，两者相等，
    不能当成内容损坏。字符串里的同样文字不动，仍按原字节核对。"""
    if b"dec" not in row:
        return row
    return DECIMAL_LITERAL.sub(
        lambda m: m[0] if m[1] is None else m[1].rstrip(b"0").rstrip(b".") + b"dec", row)


def export_row_hashes(path):
    """导出流的逐行内容指纹：{表: 行哈希排序列表}。INSERT 数组按深度拆行，
    表名取行内 id 字段前缀。除小数尾随零外行字节原样哈希——任何内容腐蚀（删行/改字节）
    都会改变集合，而行数核对发现不了。"""
    import hashlib
    tables = {}
    for stmt in iter_statements(path):
        # 导出注释粘附在语句前——跳过前导空白/行注释/块注释再判关键字
        m = re.match(rb"(?:\s|--[^\n]*\n|//[^\n]*\n|/\*.*?\*/)*INSERT\b", stmt, re.DOTALL)
        if not m:
            continue
        # 拆数组层：找第一个 [ ，逐深度拆顶层对象
        rows = split_insert_rows(stmt)
        for row in rows:
            table = row_table_key(row)
            tables.setdefault(table, []).append(hashlib.sha256(normalize_decimals(row)).hexdigest())
    return {t: sorted(h) for t, h in tables.items()}


def split_insert_rows(stmt):
    """INSERT 语句的数组元素按深度 1 拆行——字符串/标识符感知（与 iter_statements 同词法）。"""
    rows = []
    depth = 0
    in_str = None
    in_backtick = False
    escape = False
    cur = bytearray()
    started = False
    i = 0
    angle_open = "⟨".encode()
    angle_close = "⟩".encode()
    in_angle = False
    while i < len(stmt):
        ch = stmt[i:i+1]
        if in_angle:
            cur += ch
            if stmt[i:i+3] == angle_close:
                cur += stmt[i+1:i+3]
                i += 3
                in_angle = False
                continue
            i += 1
            continue
        if in_backtick:
            cur += ch
            if ch == b"`":
                in_backtick = False
            i += 1
            continue
        if in_str:
            cur += ch
            if escape:
                escape = False
            elif ch == b"\\":
                escape = True
            elif ch == in_str:
                in_str = None
            i += 1
            continue
        if stmt[i:i+3] == angle_open:
            in_angle = True
            cur += stmt[i:i+3]
            i += 3
            continue
        if ch in (b"'", b'"'):
            in_str = ch
            cur += ch
            i += 1
            continue
        if ch == b"`":
            in_backtick = True
            cur += ch
            i += 1
            continue
        if ch in (b"[", b"{"):
            depth += 1
            if depth == 2:
                started = True
                cur = bytearray()
            if depth >= 2:
                cur += ch
            i += 1
            continue
        if ch in (b"]", b"}"):
            if depth == 2 and started:
                cur += ch
                rows.append(bytes(cur))
                started = False
                cur = bytearray()
                depth -= 1
                i += 1
                continue
            depth -= 1
            if depth >= 2:
                cur += ch
            i += 1
            continue
        if depth >= 2 and started:
            cur += ch
        i += 1
    return rows


def row_table_key(row):
    """行对象 id 字段的表前缀：id: table:xxx / id: ⟨table:xxx⟩ / id: `table`:xxx。"""
    m = re.search(rb"id\s*:\s*(?:" + "⟨".encode() + rb")?`?([A-Za-z0-9_]+)", row[:200])
    return m.group(1).decode() if m else "?"


def wipe_namespaces(trial_ep, password):
    """清掉临时集群里全部命名空间——只发给它自己，是库间清场的唯一手段。"""
    leftover = sql_query(trial_ep, "trial", password, "INFO FOR ROOT", timeout=15)[0]["result"]
    for left_ns in leftover.get("namespaces", {}):
        sql_query(trial_ep, "trial", password,
                  f"REMOVE NAMESPACE IF EXISTS {upgrade.identifier(left_ns)};", timeout=120)


def start_shared_instance(args):
    """起（或重启）整轮共享的隔离实例。密码每轮一个，写在 args 上随轮传递。"""
    if not getattr(args, "inst_password", None):
        args.inst_password = secrets.token_hex(16)
    name = f"sck-trial-{os.getpid()}"
    container(args, name, args.trial_port, args.inst_password)
    active_container["name"] = name


def rebuild_tikv(args, cluster_holder):
    """整套重建 tikv 集群+共享实例。用途：a) 失败库的部分写入占住 tmpfs——
    TiKV 删除只是逻辑标记，rocksdb compaction 不保证及时归还空间，唯一确定的
    彻底清场是重建；b) 库前空间低于下限时的自愈（一次），避免一库失败拖垮整轮。
    成本约 10 秒级，远低于库间 db_pause 轮次。"""
    trial_ep = f"http://127.0.0.1:{args.trial_port}"
    subprocess.run(["podman", "rm", "-f", active_container["name"] or ""],
                   capture_output=True)
    active_container["name"] = None
    if cluster_holder.get("cluster"):
        stop_tikv_cluster(cluster_holder["cluster"])
    cluster_holder["cluster"] = start_tikv_cluster(args)
    start_shared_instance(args)
    if not wait_health(trial_ep, timeout=90):
        raise SystemExit("重建后共享隔离实例 90 秒未就绪——中止整轮")
    print(json.dumps({"tikv_cluster": "rebuilt"}), flush=True)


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
        if is_space_error(e, args.scratch):
            written = sum(f.stat().st_size for f in (raw, restore) if f.exists())
            return space_short(result, args, "导出", written // (1024 * 1024))
        result.update(status="export-failed", category=classify_error(str(e)), **sanitize_error(str(e)))
        return result
    size_mb = max(1, restore.stat().st_size // (1024 * 1024) + 1)
    # 导出只留一份：restore 生成后 raw 即删——tmpfs 不存双份（曾 308+308MB 双占）
    raw.unlink(missing_ok=True)
    # 容量口径（tikv 架构后）：数据全部落在共享 tikv 集群的 tmpfs——按导出体积
    # 两倍余量估计（不压缩数据 + WAL/副本开销；实例侧因分块导入内存有界，不再随库膨胀）。
    # 超容量的库不硬灌：报 skipped-too-large 并告警，不逐条回放几十万条。
    if size_mb * 2 > args.tikv_tmpfs_mb:
        result.update(status="skipped-too-large",
                      reason=f"导出 {size_mb}MB 两倍余量超 tikv tmpfs {args.tikv_tmpfs_mb}MB——跳过大库并告警",
                      size_mb=size_mb)
        return result
    need_mb = import_need_mb(size_mb)
    if free_space_mb(args.scratch) < need_mb:
        return space_short(result, args, "导入前", size_mb, need_mb)
    # 安全：端口非生产清单
    if args.trial_port in args.prod_ports:
        raise RuntimeError(PROD_FORBID_NOTE)
    password = args.inst_password
    trial_ep = f"http://127.0.0.1:{args.trial_port}"
    try:
        # 整轮复用单个实例（tikv 后端的实例只是无状态前端）——逐库重启容器在
        # host 网络下同端口接力有竞态（旧实例未死透时新实例 401/不就绪）。
        # 实例死了才重启：重启后走就绪窗口。
        if not wait_health(trial_ep, timeout=5):
            start_shared_instance(args)
        root = None
        ready_deadline = time.monotonic() + 45
        while time.monotonic() < ready_deadline:
            try:
                root = sql_query(trial_ep, "trial", password, "INFO FOR ROOT", timeout=10)[0]["result"]
                break
            except Exception:
                time.sleep(2)
        if root is None:
            result.update(status="instance-unhealthy", reason="就绪窗口内 root 查询未通过")
            return result
        # 实例必须为空；上轮清场若有残留先补清再复核——仍不空才中止（绝不误判数据）
        if root.get("namespaces"):
            wipe_namespaces(trial_ep, password)
            root = sql_query(trial_ep, "trial", password, "INFO FOR ROOT", timeout=15)[0]["result"]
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
        stage = "导入"
        try:
            # 与真实恢复同款的分块导入路径（约 20MB/块、逐块确认）——大文件一次
            # 整灌会在百 MB 级卡死（三路对照实证为服务端行为），分块是唯一的
            # 可信恢复路径，试导入必须测同一条路。
            upgrade.import_database_chunked(trial_ep, auth_trial, ns, db, restore)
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
            # 内容级核对：行数不变而内容腐蚀（分词器曾删字节）行数核对发现不了。
            # 恢复后重新导出，按表逐行哈希比对——除小数尾随零外内容必须逐字节等价。
            stage = "核对重导出"
            reexport = workdir / "reexport.surql"
            reexport_raw = workdir / "reexport-raw.surql"
            try:
                transfer.export_db_stable(trial_ep, auth_trial, ns, db, ddl, reexport_raw, reexport)
                src_hashes = export_row_hashes(restore)
                dst_hashes = export_row_hashes(reexport)
                content_mismatch = {}
                for t in sorted(set(src_hashes) | set(dst_hashes)):
                    if src_hashes.get(t) != dst_hashes.get(t):
                        content_mismatch[t] = {"source_rows": len(src_hashes.get(t, [])),
                                               "restored_rows": len(dst_hashes.get(t, []))}
                if content_mismatch:
                    result.update(status="content-mismatch",
                                  tables=sorted(content_mismatch)[:20],
                                  detail={t: content_mismatch[t] for t in sorted(content_mismatch)[:5]})
                    return result
                result["content_verified"] = True
            finally:
                # 重导出与导出同量级——核对完即删，tmpfs 不留第二份
                reexport.unlink(missing_ok=True)
                reexport_raw.unlink(missing_ok=True)
            result.update(status="ok", bytes=restore.stat().st_size,
                          rows=sum(expect.values()), tables=len(expect))
            return result
        except Exception as bulk_err:
            if is_space_error(bulk_err, args.scratch):
                return space_short(result, args, stage, size_mb)
            # 不逐条回放——大库回放几十万条语句是之前 82 分钟轮次的来源之一。
            # 报告带脱敏错误原文：http_transfer 的 RuntimeError 刻意不含细节
            # （stderr 日志受保护），从日志提取服务端错误行再脱敏。
            result["bulk_error_category"] = classify_error(str(bulk_err))
            detail = sanitize_detail(str(bulk_err))
            raw_log = ""
            for logcand in sorted(restore.parent.glob("*.import.stderr.log")):
                try:
                    # 服务端错误行通常在末尾——取最后 1500 字符脱敏
                    raw_log = logcand.read_text(errors="replace")[-1500:]
                    detail = sanitize_detail(raw_log)
                except Exception:
                    pass
                break
            result.update(status="import-failed", detail=detail)
            # schema 类定位信息（field/table/expected）是结构元数据不是行数据——
            # 从原文提取结构化字段，与脱敏原文互补（dirtydb 实证：否则只剩占位符）
            result.update(sanitize_error(raw_log or str(bulk_err)))
            result["bulk_error_category"] = classify_error(raw_log or str(bulk_err))
            return result
    finally:
        # 库间清场：给下一库留空实例。清不干净不遮掩——下一库的复核会中止报出。
        try:
            wipe_namespaces(trial_ep, password)
        except Exception:
            pass


# 运行中的容器名——SIGTERM 处理器据此全部清理（隔离实例+pd+tikv）。
active_container = {"name": None}
active_containers = []
# SIGTERM 到达时间（monotonic）；None=未收到。内部超时判定用。
term_received = {"at": None}


def _on_sigterm(signum, frame):
    """人工 systemctl stop 与 systemd 超时杀戮都先发 SIGTERM。
    立刻清理容器并以 0 退出——人工停止不是故障，不应触发 OnFailure 告警。
    真正的超时由内部时限（--max-runtime，早于 systemd TimeoutStartSec）先行以非零退出；
    若 SIGTERM 到达时已超过内部时限，说明是 systemd 超时补刀——以非零退出保持告警。"""
    term_received["at"] = time.monotonic()
    victims = list(active_containers)
    if active_container["name"]:
        victims.append(active_container["name"])
    for victim in victims:
        subprocess.run(["podman", "rm", "-f", victim], capture_output=True)
    # 是否已过内部时限由调用处写入的字典判断——处理器内不读 args（作用域），
    # 用 elapsed 上限近似：超过 max_runtime 的 stop 视为超时补刀。
    sys.exit(1 if term_received.get("overdue") else 0)


def unit_active(unit):
    r = subprocess.run(["systemctl", "is-active", unit], capture_output=True, text=True)
    return r.stdout.strip() in ("active", "activating")


def bluegreen_overlap():
    """换版期间蓝绿两个实例同时运行：内存紧张，且接流方可能中途切换。"""
    return all(unit_active(f"surrealdb-bg@{color}.service") for color in ("blue", "green"))


def busy_reason(args):
    busy = [u for u in args.skip_if_active if unit_active(u)]
    if busy or Path(args.fence_file).exists():
        return f"互斥：{busy} 活动或栅栏文件存在"
    if bluegreen_overlap():
        return "互斥：数据库换版中，蓝绿两个实例同时运行"
    return None


def serving_color(snippet_paths):
    """接流色：caddy upstream 片段指向蓝/绿哪个端口。与 bg 脚本同一判据。"""
    for path in snippet_paths:
        try:
            text = Path(path).read_text()
        except OSError:
            continue
        m = re.search(r"127\.0\.0\.1:(18000|18001)\b", text)
        if m:
            return {"18000": "blue", "18001": "green"}[m.group(1)]
    return None


def resolve_production_image():
    """启动时从正在接流的生产容器读取镜像引用——不写死 digest，换版后自动跟随。
    判据链：caddy 片段接流色 → 该色容器；读不到色但恰一个 surrealdb-* 在跑 → 它。
    镜像取容器创建引用；能解出 manifest digest 则归一到 repo@digest（与 service 文件
    「与生产一致」的要求同义：同一个镜像，不是同一个字符串）。"""
    color = serving_color(["/etc/caddy/db-upstream.caddy", "/etc/caddy/db-loopback.caddy"])
    candidates = []
    if color:
        candidates.append(f"surrealdb-{color}")
    else:
        r = subprocess.run(["podman", "ps", "--format", "{{.Names}}"], capture_output=True, text=True)
        running = [n for n in r.stdout.split() if n.startswith("surrealdb-")]
        if len(running) == 1:
            candidates.append(running[0])
    if not candidates:
        raise SystemExit("无法确定接流容器（caddy 片段无蓝绿端口、且 surrealdb-* 运行数不是 1）——中止")
    name = candidates[0]
    insp = subprocess.run(["podman", "inspect", name], capture_output=True, text=True)
    if insp.returncode != 0:
        raise SystemExit(f"podman inspect {name} 失败——中止")
    info = json.loads(insp.stdout)[0]
    if info.get("State", {}).get("Running") is not True:
        raise SystemExit(f"接流容器 {name} 不在运行——中止")
    ref = info.get("Config", {}).get("Image") or info.get("ImageName")
    if not ref:
        raise SystemExit(f"{name} 读不到镜像引用——中止")
    if "@sha256:" in ref:
        return ref
    # tag 引用归一到 digest（仓库内可查得到才归一，否则原样使用并告警式提示）
    d = subprocess.run(["podman", "image", "inspect", ref, "--format", "{{.Digest}}"], capture_output=True, text=True)
    digest = d.stdout.strip()
    repo = ref.split(":")[0] if "/" in ref else ref
    if d.returncode == 0 and digest.startswith("sha256:"):
        return f"{repo}@{digest}"
    return ref


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--endpoint", required=True)
    ap.add_argument("--credentials", required=True, type=Path)
    ap.add_argument("--scratch", required=True, type=Path)
    ap.add_argument("--image", default="auto", help="与生产运行实例相同的镜像引用；默认 auto——启动时从正在接流的容器解析")
    ap.add_argument("--trial-port", type=int, default=19300)
    ap.add_argument("--prod-ports", type=int, nargs="*", default=[8000, 8080, 18000, 18001, 18002, 18003])
    ap.add_argument("--db-pause", type=float, default=10.0, help="库间限速秒（默认 10）")
    ap.add_argument("--cpus", type=float, default=0.5)
    ap.add_argument("--skip-if-active", nargs="*", default=["surrealdb-offsite-backup.service"])
    ap.add_argument("--fence-file", default="/etc/surreal-ck/maintenance-fence.active")
    ap.add_argument("--report", type=Path)
    ap.add_argument("--state", type=Path, help="每库最后测成周次的状态文件（连续两周未测告警）")
    ap.add_argument("--host-network", action="store_true", help="容器 host 网络（演练机/生产 podman 3.4 常用）")
    ap.add_argument("--min-free-mb", type=int, default=1024, help="tmpfs 可用空间低于此值则跳过该库")
    ap.add_argument("--pd-bin", default="/opt/surreal-ck-backup/tikv-bin/pd-server")
    ap.add_argument("--tikv-bin", default="/opt/surreal-ck-backup/tikv-bin/tikv-server")
    ap.add_argument("--pd-port", type=int, default=24379, help="临时 pd client 端口（回环）")
    ap.add_argument("--host-reserve-mb", type=int, default=6144, help="给生产留的主机可用内存（MB），不够就不跑")
    ap.add_argument("--only", metavar="NS/DB", help="只测这一个库")
    ap.add_argument("--tikv-tmpfs-mb", type=int, default=5120, help="tikv 数据 tmpfs 上限（MB）")
    ap.add_argument("--tikv-mem-mb", type=int, default=1536)
    ap.add_argument("--pd-mem-mb", type=int, default=256)
    ap.add_argument("--instance-mem-mb", type=int, default=768, help="隔离实例固定内存（分块导入内存有界）")
    ap.add_argument("--max-container-mem-mb", type=int, default=4096,
                    help="单库隔离容器内存硬顶（MB）；超出即 skipped-too-large 告警，不硬灌")
    ap.add_argument("--max-runtime", type=int, default=19800,
                    help="内部时限秒（默认 5.5h，须早于 systemd TimeoutStartSec）——到点以非零退出触发超时告警；"
                         "systemd 的 SIGTERM 在此之后到达视为超时补刀")
    args = ap.parse_args()
    started = time.monotonic()
    deadline = started + args.max_runtime
    signal.signal(signal.SIGTERM, _on_sigterm)
    # 互斥：备份/维护进行中跳过并记录
    busy = busy_reason(args)
    if busy:
        out = {"status": "skipped", "reason": busy}
        print(json.dumps(out), flush=True)
        if args.report:
            args.report.write_text(json.dumps(out))
        return
    if args.image == "auto":
        args.image = resolve_production_image()
        print(json.dumps({"image_resolved": args.image}), flush=True)
    creds = json.loads(args.credentials.read_text())
    args.user, args.password = creds["user"], creds["password"]
    if args.trial_port in args.prod_ports:
        raise SystemExit(PROD_FORBID_NOTE)
    # 导出流只能落 tmpfs（systemd RuntimeDirectory 即 /run 下 tmpfs）——不回退磁盘
    fstype = subprocess.run(["stat", "-f", "-c", "%T", str(args.scratch)],
                            capture_output=True, text=True).stdout.strip()
    if fstype != "tmpfs":
        raise SystemExit(f"暂存目录不在 tmpfs 上（{fstype}）——明文导出不得写磁盘，中止")
    # 上轮残留清理：SIGTERM 等场景下 TemporaryDirectory 收尾可能被打断，
    # tmpfs 上的明文导出不得跨轮存留——启动即清（本服务独占该目录）
    for stale_dir in args.scratch.glob("tmp*"):
        if stale_dir.is_dir():
            shutil.rmtree(stale_dir, ignore_errors=True)
    shortage = memory_shortage(args)
    if shortage:
        out = {"status": "not-run", "reason": shortage}
        print(json.dumps(out, ensure_ascii=False), flush=True)
        if args.report:
            args.report.write_text(json.dumps(out, ensure_ascii=False))
        raise SystemExit(1)
    try:
        initial_volumes = set(subprocess.run(["podman", "volume", "ls", "--format", "{{.Name}}"],
                                             capture_output=True, text=True, timeout=20).stdout.split())
    except Exception:
        initial_volumes = set()
    # 临时 TiKV 集群（rocksdb 有累计 ~130MB 服务端死锁且非生产路径）——
    # 起不来则整轮无法测：中止并非零退出（OnFailure 告警）。
    cluster_holder = {"cluster": start_tikv_cluster(args)}
    # 注册必须先于任何可能失败的语句——集群是子进程，泄漏会占住端口毒化下一轮；
    # holder 模式：重建后 atexit 停的是当前集群而非初始引用
    atexit.register(lambda: stop_tikv_cluster(cluster_holder["cluster"]) if cluster_holder.get("cluster") else None)
    print(json.dumps({"tikv_cluster": "up", "dir": str(cluster_holder["cluster"]["dir"])}), flush=True)
    if args.trial_port in args.prod_ports:
        raise SystemExit(PROD_FORBID_NOTE)
    start_shared_instance(args)
    # 正常退出也要收掉共享实例——此前只有 SIGTERM 路径清理，实例在轮次结束后泄漏
    atexit.register(lambda: subprocess.run(["podman", "rm", "-f", active_container["name"] or ""],
                                           capture_output=True) if active_container["name"] else None)
    trial_ep0 = f"http://127.0.0.1:{args.trial_port}"
    if not wait_health(trial_ep0, timeout=90):
        raise SystemExit("共享隔离实例 90 秒未就绪——中止整轮")
    root = sql_query(args.endpoint, args.user, args.password, "INFO FOR ROOT")[0]["result"]
    # 上轮被 OOM/SIGKILL 杀掉时报告文件停在 incomplete——启动即指出上轮停在哪个库，
    # 否则中断轮次在 journal/报告里完全不可见（生产实证：OOM 后 last-report 是上一轮）
    if args.report and args.report.exists():
        try:
            prev = json.loads(args.report.read_text())
            if prev.get("incomplete"):
                last = (prev.get("dbs") or [{}])[-1]
                print(json.dumps({"previous_run": "interrupted-incomplete",
                                  "last_db": last.get("db"), "last_status": last.get("status"),
                                  "dbs_done": len(prev.get("dbs") or [])}, ensure_ascii=False), flush=True)
        except Exception:
            pass
    report = {"status": "ok", "dbs": [], "started": time.time()}

    def save_progress():
        """每库结果落盘——进程被杀后报告文件仍精确反映停在哪个库。
        终态写盘时 incomplete 键消失（见文件尾部）。"""
        if not args.report:
            return
        snap = dict(report)
        snap["incomplete"] = True
        snap["progress_at"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        try:
            args.report.write_text(json.dumps(snap, ensure_ascii=False, indent=1))
        except Exception:
            pass
    failures = 0
    term_received["overdue"] = False
    for ns in root["namespaces"]:
        nsinfo = sql_query(args.endpoint, args.user, args.password, "INFO FOR NAMESPACE", ns=ns)[0]["result"]
        for db, ddl in sorted(nsinfo.get("databases", {}).items()):
            if args.only and f"{ns}/{db}" != args.only:
                continue
            # 内部时限：先于 systemd TimeoutStartSec 到点——这才是「真正的超时」告警路径
            if time.monotonic() > deadline:
                term_received["overdue"] = True
                report["dbs"].append({"db": f"{ns}/{db}", "status": "deferred",
                                      "reason": "内部时限到——超时告警"})
                report["timeout"] = True
                print(json.dumps(report["dbs"][-1], ensure_ascii=False), flush=True)
                save_progress()
                break
            # 运行途中备份/维护开始：剩余库全部停下记录，不与备份争导出负载
            busy = busy_reason(args)
            if busy:
                report["dbs"].append({"db": f"{ns}/{db}", "status": "deferred",
                                      "reason": f"{busy}——剩余库顺延下周"})
                report["mutex_stopped"] = True
                print(json.dumps(report["dbs"][-1], ensure_ascii=False), flush=True)
                save_progress()
                break
            # 前序库的数据在 TiKV 里删了也不会马上归还空间，重建是唯一确定的清场。
            if free_space_mb(args.scratch) < args.min_free_mb:
                print(json.dumps({"tikv_cluster": "rebuild-for-space", "free_mb": free_space_mb(args.scratch)}), flush=True)
                rebuild_tikv(args, cluster_holder)
            # 枚举后被删的库：执行前复核存在，消失则归档跳过
            if db not in sql_query(args.endpoint, args.user, args.password, "INFO FOR NAMESPACE", ns=ns)[0]["result"].get("databases", {}):
                continue
            with tempfile.TemporaryDirectory(dir=args.scratch) as td:
                r = trial_db(args, ns, db, ddl, Path(td))
            if r["status"] == "space-short":
                # 可能只是前序库的残留占着：清场后重试一次，仍不够才算这个库测不了，绝不回退磁盘。
                print(json.dumps({**r, "retry": "rebuild"}, ensure_ascii=False), flush=True)
                rebuild_tikv(args, cluster_holder)
                with tempfile.TemporaryDirectory(dir=args.scratch) as td:
                    r = trial_db(args, ns, db, ddl, Path(td))
                if r["status"] == "space-short":
                    r["status"] = "skipped"
                    rebuild_tikv(args, cluster_holder)
            report["dbs"].append(r)
            if r["status"] not in ("ok", "skipped", "skipped-too-large", "deferred"):
                failures += 1
            print(json.dumps(r, ensure_ascii=False), flush=True)
            save_progress()
            # 失败库的部分写入占住 TiKV/tmpfs——逻辑删除不可靠归还，整套重建
            # 是唯一确定的彻底清场；一库失败绝不允许拖垮整轮（生产实证 94 库连坐）
            if r["status"] not in ("ok", "skipped", "skipped-too-large", "deferred"):
                try:
                    rebuild_tikv(args, cluster_holder)
                except SystemExit:
                    raise
                except Exception as rb_err:
                    print(json.dumps({"warning": "rebuild-failed", "detail": str(rb_err)[:200]}), flush=True)
            time.sleep(args.db_pause)
        if report.get("mutex_stopped"):
            break
    if args.only and not report["dbs"]:
        raise SystemExit(f"没有找到 --only 指定的库 {args.only}")
    report["seconds"] = round(time.monotonic() - started, 1)
    report["failure_count"] = failures
    # 未测到的库单独计数：空间不足跳过、备份开始顺延都不算测过
    space_skips = [r["db"] for r in report["dbs"]
                   if r["status"] == "skipped" and "tmpfs" in r.get("reason", "")]
    report["untested_count"] = len([r for r in report["dbs"] if r["status"] in ("skipped", "deferred", "skipped-too-large")])
    report["space_skips"] = space_skips
    # 连续两周未测同一库 → 告警。状态文件记录每库最后测过的 ISO 周。
    week = time.strftime("%G-W%V")
    state = {}
    if args.state and args.state.exists():
        try:
            state = json.loads(args.state.read_text())
        except Exception:
            state = {}
    stale = []
    for r in report["dbs"]:
        if r["status"] in ("ok", "import-failed", "count-mismatch"):
            state[r["db"]] = week
    for r in report["dbs"]:
        if r["status"] in ("skipped", "deferred", "skipped-too-large"):
            last = state.get(r["db"])
            if last and last != week:
                # 上周也没测到（状态未更新到本周）且本周又未测 → 连续两周
                stale.append(r["db"])
            elif last is None:
                stale.append(r["db"])  # 从未测成过
    report["stale_untested"] = stale
    if failures:
        report["status"] = "failures"
    elif report["untested_count"]:
        report["status"] = "partial"
    else:
        report["status"] = "ok"
    if args.state:
        args.state.parent.mkdir(parents=True, exist_ok=True)
        args.state.write_text(json.dumps(state))
    # 匿名卷泄漏核验：--tmpfs /logs 覆盖后不应再产生新卷。运行前后差集非空即报告。
    try:
        vols = subprocess.run(["podman", "volume", "ls", "--format", "{{.Name}}"],
                              capture_output=True, text=True, timeout=20).stdout.split()
        leaked = [v for v in vols if v not in initial_volumes]
        if leaked:
            report["volume_leak"] = len(leaked)
            print(json.dumps({"warning": "volume-leak", "count": len(leaked)}), flush=True)
    except Exception:
        pass
    if args.report:
        args.report.write_text(json.dumps(report, ensure_ascii=False, indent=1))
    print(json.dumps({"status": report["status"], "dbs": len(report["dbs"]),
                      "untested": report["untested_count"],
                      "failures": failures, "seconds": report["seconds"]}), flush=True)
    # 告警语义：导入失败、空间不足（资源配置失当）、连续两周未测 → 非零触发 OnFailure；
    # 备份/维护顺延是设计内行为，只记录不告警
    # skipped-too-large 与超时同属资源配置失当/运行异常——都告警
    too_large = [r["db"] for r in report["dbs"] if r["status"] == "skipped-too-large"]
    sys.exit(1 if (failures or space_skips or stale or too_large or report.get("timeout")) else 0)


if __name__ == "__main__":
    main()
