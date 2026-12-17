#!/usr/bin/env python3
"""只读 schema 符合性扫描：逐库逐表找出不满足当前 schema 的行。

输出只有库名、表名、字段名、违反类型、数量——不输出任何记录内容。
只读：纯 SELECT/INFO，不写、不 DDL、不对不存在的库 USE。
分批限速可中断续跑：状态文件原子更新，中断后从上一完成点继续。

违反类型：
  type-mismatch   字段值不符合 TYPE（服务端 type::is_* 判定）
  missing-field   必填字段缺失（NONE）
  unknown-field   SCHEMAFULL 表出现 schema 未定义的字段
  unverifiable    带 ASSERT 的字段——ASSERT 表达式不在客户端求值，只计数备案
"""
import argparse
import json
import base64
import os
from pathlib import Path
import re
import sys
import tempfile
import time
import urllib.request
import urllib.error

TYPE_IS = {
    "string": "type::is_string", "int": "type::is_int", "float": "type::is_float",
    "number": "type::is_number", "decimal": "type::is_decimal", "bool": "type::is_bool",
    "datetime": "type::is_datetime", "object": "type::is_object", "array": "type::is_array",
    "duration": "type::is_duration", "uuid": "type::is_uuid", "bytes": "type::is_bytes",
    "any": None,
}


def esc(name):
    if re.fullmatch(r"[a-zA-Z_][a-zA-Z0-9_]*", name):
        return name
    return "`" + name.replace("`", "\\`") + "`"


def parse_type(expr):
    """解析 TYPE 表达式为 (optional, checkers)。checkers: 或支列表，每支 (kind, inner)。
    覆盖常用子集；无法解析返回 None（记入 unverifiable）。"""
    expr = expr.strip()
    # 去掉类型后的约束段（ASSERT/DEFAULT/VALUE/READONLY 等由调用方先剥离）
    optional = False
    m = re.fullmatch(r"option<(.+)>", expr, re.S)
    if m:
        optional = True
        expr = m.group(1).strip()
    # union：顶层 |
    parts, depth, cur = [], 0, ""
    for ch in expr:
        if ch == "<":
            depth += 1
        elif ch == ">":
            depth -= 1
        if ch == "|" and depth == 0:
            parts.append(cur)
            cur = ""
        else:
            cur += ch
    parts.append(cur)
    checkers = []
    for part in parts:
        part = part.strip()
        m = re.fullmatch(r"record(<[^>]+>)?", part)
        if m:
            checkers.append(("record", None))
            continue
        m = re.fullmatch(r"array<(.+?)(?:,\s*\d+)?>", part, re.S)
        if m:
            checkers.append(("array", None))
            continue
        if part == "array":
            checkers.append(("array", None))
            continue
        base = re.fullmatch(r"[a-z]+", part)
        if base and part in TYPE_IS:
            checkers.append((part, None))
            continue
        # 字面量/复杂类型——无法验证
        return (optional, None)
    return (optional, checkers)


def split_field_def(defn):
    """从 DEFINE FIELD 定义拆出字段名、TYPE 表达式、有无 ASSERT。"""
    m = re.match(r"\s*DEFINE\s+FIELD\s+(?:IF\s+EXISTS\s+|OVERWRITE\s+)?(\S+)\s+ON\s+(?:TABLE\s+)?(\S+)(.*)", defn, re.S)
    if not m:
        return None
    name, _table, rest = m.group(1), m.group(2), m.group(3)
    tm = re.search(r"\bTYPE\s+", rest)
    type_expr = None
    if tm:
        start = tm.end()
        # TYPE 表达式延伸到顶层 ASSERT/DEFAULT/VALUE/READONLY/PERMISSIONS/COMMENT/FLEXIBLE 或结尾
        depth, end = 0, len(rest)
        kw = re.compile(r"\s(ASSERT|DEFAULT|VALUE|READONLY|PERMISSIONS|COMMENT|FLEXIBLE)\b")
        pos = start
        for km in kw.finditer(rest, start):
            seg = rest[start:km.start()]
            if seg.count("<") == seg.count(">"):
                end = km.start()
                break
        type_expr = rest[start:end].strip()
    flexible = bool(re.search(r"\bFLEXIBLE\b", rest))
    has_assert = bool(re.search(r"\bASSERT\b", rest))
    return {"name": name.strip("`"), "type": type_expr, "flexible": flexible, "assert": has_assert}


class Scanner:
    def __init__(self, endpoint, user, password, rate, batch):
        self.endpoint = endpoint.rstrip("/")
        self.auth = "Basic " + base64.b64encode(f"{user}:{password}".encode()).decode()
        self.rate = rate  # 请求/秒
        self.batch = batch
        self._last = 0.0

    def sql(self, q, ns=None, db=None):
        gap = 1.0 / self.rate
        wait = self._last + gap - time.monotonic()
        if wait > 0:
            time.sleep(wait)
        self._last = time.monotonic()
        headers = {"Accept": "application/json", "Authorization": self.auth}
        if ns:
            headers["Surreal-NS"] = ns
        if db:
            headers["Surreal-DB"] = db
        req = urllib.request.Request(self.endpoint + "/sql", data=q.encode(), headers=headers, method="POST")
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                return json.loads(r.read())
        except urllib.error.HTTPError as e:
            raise RuntimeError(f"HTTP {e.code}: {e.read()[:100]!r}")

    def sql_ok(self, q, ns=None, db=None):
        res = self.sql(q, ns, db)
        out = []
        for item in res:
            if item["status"] != "OK":
                raise RuntimeError(str(item.get("result"))[:120])
            out.append(item.get("result"))
        return out


def scan_table(scanner, ns, db, table, fields, schemafull, counts):
    """扫一张表。类型违例用服务端 type::is_* 计数；未知/缺失字段客户端按批核对。"""
    # 1) 服务端类型检查：每字段一条 count，合并一次请求
    stmts = []
    keys = []
    for f in fields:
        if f["type"] is None:
            continue
        parsed = parse_type(f["type"])
        if parsed[1] is None:
            if f["assert"]:
                counts["fields_unverifiable"] += 1
            continue
        optional, checkers = parsed
        fname = esc(f["name"])
        conds = " OR ".join(f"type::is_{k}({fname})" for k, _ in checkers if k in TYPE_IS and TYPE_IS[k])
        if "record" in [k for k, _ in checkers]:
            conds = (conds + " OR " if conds else "") + f"type::is_record({fname})"
        if not conds:
            continue
        cond = f"{fname} IS NOT NONE AND NOT ({conds})"
        stmts.append(f"SELECT count() AS c FROM {esc(table)} WHERE {cond} GROUP ALL")
        keys.append((f["name"], optional))
    if stmts:
        res = scanner.sql(";".join(stmts), ns, db)
        for (fname, _opt), item in zip(keys, res):
            if item["status"] == "OK":
                c = (item["result"] or [{}])[0].get("c", 0) if item["result"] else 0
                if c:
                    counts["violations"].append({"field": fname, "kind": "type-mismatch", "count": c})
            else:
                counts["errors"] += 1
    # 2) 未知/缺失字段：客户端按批核对键名（不记内容）
    known = {f["name"] for f in fields}
    # 嵌套字段（a.b）只看顶层
    top_known = {k.split(".")[0] for k in known} | {"id"}
    required_top = {f["name"] for f in fields if f["type"] is not None
                    and not parse_type(f["type"])[0] and "." not in f["name"]}
    offset = 0
    missing_counts = {}
    unknown_count = 0
    unknown_fields = {}
    while True:
        rows = scanner.sql_ok(f"SELECT * FROM {esc(table)} LIMIT {scanner.batch} START {offset}", ns, db)[0] or []
        if not rows:
            break
        for row in rows:
            if not isinstance(row, dict):
                continue
            if schemafull:
                for key in row:
                    if key not in top_known:
                        unknown_count += 1
                        unknown_fields[key] = unknown_fields.get(key, 0) + 1
            for req in required_top:
                if req not in row or row.get(req) is None:
                    missing_counts[req] = missing_counts.get(req, 0) + 1
        counts["rows_scanned"] += len(rows)
        offset += len(rows)
        if len(rows) < scanner.batch:
            break
    for fname, c in unknown_fields.items():
        counts["violations"].append({"field": fname, "kind": "unknown-field", "count": c})
    for fname, c in missing_counts.items():
        counts["violations"].append({"field": fname, "kind": "missing-field", "count": c})


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--endpoint", required=True)
    ap.add_argument("--credentials", required=True, type=Path)
    ap.add_argument("--state", required=True, type=Path, help="续跑状态文件")
    ap.add_argument("--rate", type=float, default=4.0, help="请求/秒上限（默认 4）")
    ap.add_argument("--batch", type=int, default=200, help="行扫描每批（默认 200）")
    ap.add_argument("--output", type=Path, help="结果 JSON（默认 stdout）")
    args = ap.parse_args()
    creds = json.loads(args.credentials.read_text())
    scanner = Scanner(args.endpoint, creds["user"], creds["password"], args.rate, args.batch)
    state = json.loads(args.state.read_text()) if args.state.is_file() else {"done": []}
    done = set(tuple(x) for x in state["done"])

    report = {"tables_scanned": 0, "rows_scanned": 0, "fields_unverifiable": 0,
              "errors": 0, "violations_by_table": {}, "started": time.time()}
    root = scanner.sql_ok("INFO FOR ROOT")[0]
    namespaces = list(root["namespaces"].keys())
    for ns in namespaces:
        # 只 USE NS 列库，绝不 USE 不存在的库
        nsinfo = scanner.sql_ok("INFO FOR NAMESPACE", ns=ns)[0]
        for db in list(nsinfo.get("databases", {}).keys()):
            # 复查库仍存在（防扫描期间删除后 USE 重建）
            if db not in scanner.sql_ok("INFO FOR NAMESPACE", ns=ns)[0].get("databases", {}):
                continue
            dbinfo = scanner.sql_ok("INFO FOR DATABASE", ns=ns, db=db)[0]
            tables = list(dbinfo.get("tables", {}).keys())
            for table in tables:
                if (ns, db, table) in done:
                    continue
                counts = {"violations": [], "rows_scanned": 0, "errors": 0, "fields_unverifiable": 0}
                try:
                    tinfo = scanner.sql_ok(f"INFO FOR TABLE {esc(table)}", ns=ns, db=db)[0]
                    fields = []
                    for fdef in (tinfo.get("fields") or {}).values():
                        parsed = split_field_def(fdef)
                        if parsed:
                            fields.append(parsed)
                    table_def = (dbinfo.get("tables") or {}).get(table, "")
                    schemafull = "SCHEMAFULL" in table_def.upper()
                    scan_table(scanner, ns, db, table, fields, schemafull, counts)
                except Exception as e:
                    counts["errors"] += 1
                    counts["error_detail"] = str(e)[:150]
                report["tables_scanned"] += 1
                report["rows_scanned"] += counts["rows_scanned"]
                report["errors"] += counts["errors"]
                report["fields_unverifiable"] += counts["fields_unverifiable"]
                if counts["violations"]:
                    report["violations_by_table"][f"{ns}/{db}/{table}"] = counts["violations"]
                done.add((ns, db, table))
                # 状态原子落盘——中断续跑
                tmp = args.state.with_suffix(".tmp")
                tmp.write_text(json.dumps({"done": sorted([list(x) for x in done])}))
                os.replace(tmp, args.state)
    report["seconds"] = round(time.time() - report["started"], 1)
    report.pop("started")
    out = json.dumps(report, ensure_ascii=False, indent=1)
    if args.output:
        args.output.write_text(out)
    print(out)
    sys.exit(1 if report["errors"] else 0)


if __name__ == "__main__":
    main()
