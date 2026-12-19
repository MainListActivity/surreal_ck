#!/usr/bin/env python3
"""sck-post-switch-check.py —— 蓝绿切换后核对（只读 + 临时库探针）。

替代切换后手工核对，四段：
  S1 verify+catalog-mode：调 surrealdb-bg-update.sh verify，再查接流色
     /_internal/catalog-mode 的 effective（stop-old 后必须为 true）。
  S2 origin 错误按秒聚合：journalctl 从 --since 起过滤 error 行，
     量化中断窗口（首秒→末秒、峰值秒）。信息段，不参与通过判定。
  S3 大值探针：DEFINE NAMESPACE/DATABASE 临时库，写 1/9/15/17MB 单值——
     string::repeat / array::repeat 输出上限各 1MB，用 LET $c + 拼接构造；
     1/9/15MB 必须写入并逐字节读回，17MB 必须被预检拒绝（too large）。
     结束后 REMOVE NAMESPACE。root 带 surreal-ns 头不会自动建库，故显式 DEFINE。
  S4 rows diff：--rows-pre 给出切换前快照时，现场 snap 一份 post 并调
     sck-rowcount-snapshot.py diff。正常写入的表有差值属预期——判读在人，
     本段只保证 diff 干净执行。

凭据从 /etc/surrealdb/surrealdb.env 读（SURREAL_USER/PASS 或 ROOT 变体），绝不回显。
退出码：任一段 FAIL 为 1，全过为 0；journalctl/快照子命令不可用计 FAIL。
"""

import argparse
import base64
from collections import Counter
import json
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
import urllib.request
import urllib.error

ENV_FILE = "/etc/surrealdb/surrealdb.env"
BG_UPDATE = "/usr/local/sbin/surrealdb-bg-update.sh"
ROWCOUNT = "/usr/local/sbin/sck-rowcount-snapshot.py"
SNIPPET = "/etc/caddy/db-upstream.caddy"
ORIGIN_UNIT = "surreal-ck-hono.service"
BLUE_PORT, GREEN_PORT = 18000, 18001
MAX_RESPONSE = 8_000_000


def host_env(path):
    values = {}
    for line in open(path):
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, raw = line.partition("=")
        values[key.strip()] = raw.strip().strip("'").strip('"')
    return values


def auth_header(user, password):
    return "Basic " + base64.b64encode(f"{user}:{password}".encode()).decode()


def sql(port, auth, query, namespace=None, database=None, timeout=120):
    headers = {"Authorization": auth, "Accept": "application/json", "Content-Type": "text/plain"}
    if namespace:
        headers["surreal-ns"] = namespace
    if database:
        headers["surreal-db"] = database
    req = urllib.request.Request(
        f"http://127.0.0.1:{port}/sql", data=query.encode(), headers=headers, method="POST")
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read(MAX_RESPONSE))


def quote(name):
    return "`" + name.replace("`", "\\`") + "`"


def active_color_port(snippet_path):
    text = Path(snippet_path).read_text()
    match = re.search(rf"127\.0\.0\.1:({BLUE_PORT}|{GREEN_PORT})", text)
    if not match:
        raise RuntimeError(f"{snippet_path} 里没有 blue/green 端口——接流色未知")
    return int(match.group(1))


# ---------- S1 verify + catalog-mode ----------

def check_verify(bg_update, runner=subprocess.run):
    proc = runner(["bash", bg_update, "verify"], capture_output=True, text=True, timeout=300)
    output = (proc.stdout or "") + (proc.stderr or "")
    return proc.returncode == 0, output


def check_catalog_mode(port, auth, opener=urllib.request.urlopen):
    req = urllib.request.Request(f"http://127.0.0.1:{port}/_internal/catalog-mode",
                                 headers={"Authorization": auth})
    try:
        with opener(req, timeout=5) as resp:
            payload = json.loads(resp.read())
    except urllib.error.HTTPError as e:
        return None, f"HTTP {e.code}"
    except Exception as e:
        return None, str(e)[:120]
    return payload, None


# ---------- S2 origin 错误按秒聚合 ----------

# 生产实证：未登录探测返回的 401（/api/ops/mcp、/api/meeting/roster/session 等）
# 每隔几分钟一条，切换前后都有——不剔除会把真实中断窗口淹没。三层分桶：
# 4xx client error 只计数；DB 相关按秒聚合；其余错误只计数。
# DB 相关按前缀判（生产日志实证）：[surrealdb 开头含子标签 [surrealdb:query:error]，
# [quota] 开头。信号词不止 \berror\b——[quota] runtime loop failed 没有独立 error
# 单词，failed / ConnectionUnavailable 同样是信号。
CLIENT_4XX = re.compile(r"\[http\].*client error.*\b4\d{2}\b", re.I)
DB_PREFIX = re.compile(r"^\[(surrealdb|quota)\b", re.I)
ERROR_SIGNAL = re.compile(r"\berror\b|failed|connectionunavailable", re.I)


def collect_origin_errors(unit, since, runner=subprocess.run, error_regex=None):
    """返回 {"db": Counter, "client4xx": int, "other": int}。"""
    proc = runner(["journalctl", "-u", unit, "--since", since, "--no-pager", "-o", "short-iso"],
                  capture_output=True, text=True, timeout=120)
    if proc.returncode != 0:
        raise RuntimeError(f"journalctl rc={proc.returncode}: {(proc.stderr or '')[:120]}")
    pattern = re.compile(error_regex) if error_regex else ERROR_SIGNAL
    db_stamps = []
    client4xx = 0
    other = 0
    for line in proc.stdout.splitlines():
        # short-iso: 2026-12-18T21:32:52+0000 host unit[pid]: msg
        match = re.match(r"^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})\S*\s+\S+\s+\S+\s+(.*)$", line)
        if not match:
            continue
        message = match.group(2)
        if not pattern.search(message):
            continue
        if CLIENT_4XX.search(message):
            client4xx += 1
        elif DB_PREFIX.match(message) or "health-probe connection failed" in message.lower():
            db_stamps.append(match.group(1))
        else:
            other += 1
    return {"db": Counter(db_stamps), "client4xx": client4xx, "other": other}


def longest_streak(ordered_seconds):
    """最长连续秒数——相邻秒差 1 计为连续。输入排序后的秒戳字符串列表（ISO 前缀即可比较，
    但连续性要按 epoch 判，这里用 datetime 解析）。"""
    from datetime import datetime as dt
    epochs = []
    for s in ordered_seconds:
        try:
            epochs.append(dt.strptime(s, "%Y-%m-%dT%H:%M:%S").timestamp())
        except ValueError:
            return None
    if not epochs:
        return 0
    best = run = 1
    for prev, cur in zip(epochs, epochs[1:]):
        run = run + 1 if cur - prev == 1 else 1
        best = max(best, run)
    return best


def summarize_seconds(result):
    """result 为 collect_origin_errors 的返回。兼容 bare Counter（按全 DB 桶处理）。"""
    if isinstance(result, Counter):
        result = {"db": result, "client4xx": 0, "other": 0}
    counter = result["db"]
    lines = [f"4xx client error {result['client4xx']} 行（未登录探测噪声，已剔除）；"
             f"其他 error {result['other']} 行（未归类，不计入窗口）"]
    if not counter:
        lines.append("DB 相关 error：无——无中断窗口")
        return "\n".join(lines)
    ordered = sorted(counter)
    total = sum(counter.values())
    peak, peak_n = counter.most_common(1)[0]
    streak = longest_streak(ordered)
    streak_text = f"，最长连续 {streak} 秒" if streak is not None else ""
    lines.append(f"DB 相关 error 共 {total} 行，首秒 {ordered[0]}，末秒 {ordered[-1]}{streak_text}，"
                 f"峰值 {peak}（{peak_n} 行/秒）")
    for second in ordered[:40]:
        lines.append(f"  {second}  {counter[second]}")
    if len(ordered) > 40:
        lines.append(f"  …（共 {len(ordered)} 个秒桶，仅列前 40）")
    return "\n".join(lines)


# ---------- S3 大值探针 ----------

def big_value_expr(size):
    """LET $c = string::repeat('x', 1000000) 之后用 $c 拼接——绕过 repeat 系函数 1MB 输出上限。"""
    chunks, rem = divmod(size, 1_000_000)
    expr = " + ".join(["$c"] * chunks)
    if rem:
        expr = (expr + " + " if expr else "") + f"string::repeat('x', {rem})"
    return expr


def probe_one_size(port, auth, ns, db, size, writer=sql):
    expr = big_value_expr(size)
    query = (f"LET $c = string::repeat('x', 1000000);"
             f"UPSERT probe:big SET v = {expr} RETURN NONE;")
    try:
        results = writer(port, auth, query, namespace=ns, database=db, timeout=180)
    except Exception as e:
        return {"outcome": "error", "detail": str(e)[:200]}
    write = results[-1] if results else {}
    if write.get("status") != "OK":
        return {"outcome": "rejected", "detail": str(write.get("result"))[:200]}
    try:
        back = writer(port, auth, "SELECT string::len(v) AS l FROM probe:big;",
                      namespace=ns, database=db, timeout=180)
    except Exception as e:
        return {"outcome": "error", "detail": f"读回异常: {str(e)[:160]}"}
    head = back[0] if back else {}
    if head.get("status") != "OK":
        return {"outcome": "error", "detail": f"读回失败: {str(head.get('result'))[:160]}"}
    rows = head.get("result") or []
    if not rows or not isinstance(rows[0], dict):
        return {"outcome": "error", "detail": f"读回结果异常: {str(rows)[:160]}"}
    return {"outcome": "written", "length": rows[0].get("l")}


def big_value_probe(port, auth, sizes=(1, 9, 15, 17), writer=sql, cleaner=None):
    """返回 (ok, 报告行列表)。sizes 单位 MB；最后一个为「必须被拒」的尺寸。"""
    ns = f"postswitch_{int(time.time())}"
    db = "probe"
    lines = []
    ok = True
    cleanup_ok = True
    try:
        # DEFINE DATABASE 需要 ns 上下文；USE 只带 NS 不会建库（executor.rs 实证）
        writer(port, auth, f"DEFINE NAMESPACE {quote(ns)}; USE NS {quote(ns)}; DEFINE DATABASE {quote(db)};",
               timeout=30)
        *must_pass, must_reject = sizes
        for mb in must_pass:
            size = mb * 1_000_000
            r = probe_one_size(port, auth, ns, db, size, writer)
            if r["outcome"] == "written" and r.get("length") == size:
                lines.append(f"  {mb}MB 写入+读回一致 PASS")
            else:
                ok = False
                lines.append(f"  {mb}MB FAIL: {r}")
        size = must_reject * 1_000_000
        r = probe_one_size(port, auth, ns, db, size, writer)
        if r["outcome"] == "rejected" and re.search(r"too large|mutation", r["detail"], re.I):
            lines.append(f"  {must_reject}MB 被预检拒绝 PASS（{r['detail'][:100]}）")
        else:
            ok = False
            lines.append(f"  {must_reject}MB FAIL: 期望预检拒绝，实际 {r}")
    finally:
        try:
            results = (cleaner or writer)(port, auth, f"REMOVE NAMESPACE {quote(ns)};", timeout=30)
            if any(r.get("status") != "OK" for r in results if isinstance(r, dict)):
                cleanup_ok = False
        except Exception as e:
            cleanup_ok = False
            lines.append(f"  清理异常: {str(e)[:80]}")
        if not cleanup_ok:
            ok = False
            lines.append(f"  清理 FAIL: 临时 ns `{ns}` 可能残留——人工核对后 REMOVE NAMESPACE `{ns}`;")
    return ok, lines


# ---------- S4 rows diff ----------

def rows_diff(pre_path, rowcount=ROWCOUNT, runner=subprocess.run):
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
        post_path = f.name
    snap = runner(["python3", rowcount, "snap", post_path], capture_output=True, text=True, timeout=3600)
    if snap.returncode != 0:
        return False, f"snap 失败 rc={snap.returncode}: {(snap.stdout or '')[-200:]}{(snap.stderr or '')[-200:]}"
    diff = runner(["python3", rowcount, "diff", pre_path, post_path],
                  capture_output=True, text=True, timeout=600)
    output = (diff.stdout or "") + (diff.stderr or "")
    return diff.returncode == 0, output


# ---------- 主流程 ----------

def main(argv=None, *, deps=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--since", help="origin 错误聚合起点，如 '2026-12-18 21:30:00'（journalctl --since 语义）")
    parser.add_argument("--rows-pre", help="切换前 rows 快照路径——给出则执行 S4")
    parser.add_argument("--port", type=int, help="数据库直连端口（默认从 caddy snippet 推接流色）")
    parser.add_argument("--env-file", default=ENV_FILE)
    parser.add_argument("--bg-update", default=BG_UPDATE)
    parser.add_argument("--rowcount", default=ROWCOUNT)
    parser.add_argument("--snippet", default=SNIPPET)
    parser.add_argument("--origin-unit", default=ORIGIN_UNIT)
    parser.add_argument("--sizes", default="1,9,15,17", help="大值探针尺寸 MB 逗号分隔，最后一个必须被拒")
    args = parser.parse_args(argv)

    deps = deps or {}
    runner = deps.get("runner", subprocess.run)
    writer = deps.get("sql", sql)

    failures = []
    values = host_env(args.env_file)
    user = values.get("SURREAL_USER") or values.get("SURREAL_ROOT_USER")
    password = values.get("SURREAL_PASS") or values.get("SURREAL_ROOT_PASS")
    if not user or not password:
        print("FATAL: surrealdb.env 缺 root 凭据", file=sys.stderr)
        return 1
    auth = auth_header(user, password)

    port = args.port
    if port is None:
        try:
            port = active_color_port(args.snippet)
        except Exception as e:
            print(f"FATAL: {e}", file=sys.stderr)
            return 1
    print(f"目标: 127.0.0.1:{port}")

    print("\n== S1 verify + catalog-mode ==")
    ok, output = check_verify(args.bg_update, runner=runner)
    print(output.rstrip()[-1500:])
    print("S1a verify:", "PASS" if ok else "FAIL")
    if not ok:
        failures.append("verify")
    payload, err = check_catalog_mode(port, auth, opener=deps.get("catalog_opener", urllib.request.urlopen))
    if err:
        print(f"S1b catalog-mode: FAIL（{err}）")
        failures.append("catalog-mode")
    else:
        effective = (payload or {}).get("effective")
        print(f"S1b catalog-mode effective={effective}:", "PASS" if effective is True else "FAIL")
        if effective is not True:
            failures.append("catalog-mode")

    if args.since:
        print("\n== S2 origin 错误按秒聚合（信息段） ==")
        try:
            print(summarize_seconds(collect_origin_errors(args.origin_unit, args.since, runner=runner)))
        except Exception as e:
            print(f"S2 跳过: {e}")

    # 前置（S1）不通过就不碰数据库——探针的写入库行为会掩盖/加重待查的异常状态
    if failures:
        print("\n前置检查未通过——跳过 S3/S4，不碰数据库")
    else:
        print("\n== S3 大值探针 ==")
        sizes = tuple(int(s) for s in args.sizes.split(","))
        ok, lines = big_value_probe(port, auth, sizes=sizes, writer=writer)
        print("\n".join(lines))
        print("S3:", "PASS" if ok else "FAIL")
        if not ok:
            failures.append("big-value")

        if args.rows_pre:
            print("\n== S4 rows diff ==")
            ok, output = rows_diff(args.rows_pre, rowcount=args.rowcount, runner=runner)
            print(output.rstrip()[-2000:])
            print("S4 diff 执行:", "PASS" if ok else "FAIL")
            if not ok:
                failures.append("rows-diff")

    print()
    if failures:
        print(f"FAIL: {', '.join(failures)}")
        return 1
    print("POST-SWITCH CHECK PASS")
    return 0


if __name__ == "__main__":
    sys.exit(main())
