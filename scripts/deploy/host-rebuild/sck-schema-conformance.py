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


def escf(name):
    """字段名统一加反引号——用户列名可能是保留字，裸标识符会让整条合并查询失败。"""
    return "`" + name.replace("`", "\\`") + "`"


def categorize_error(exc):
    """出错类别——报告只带类别与表名，不带行数据。异常文本截断到 150 字符，
    扫描异常来自驱动/HTTP 层（超时、连接、查询拒绝），不含行内容。"""
    text = str(exc).lower()
    if "timeout" in text or "timed out" in text or "deadline" in text:
        return "timeout"
    if "connection" in text or "refused" in text or "reset" in text or "eof" in text:
        return "connection"
    if "permission" in text or "forbidden" in text or "401" in text or "403" in text:
        return "permission"
    if "http" in text:
        return "http-error"
    return "other"


def parse_type(expr):
    """解析 TYPE 表达式为 (optional, checkers, literals)。
    optional：联合含 none 或 option<…>。
    checkers：type::is_* 可验证的基础类型集合（string/int/float/number/decimal/bool/datetime/object/array/duration/uuid/bytes/record/any）。
    literals：枚举字面量（字符串/数字/bool）——按值比对验证。
    无法解析返回 (optional, None, None)——调用方计入 unparsed，绝不静默、绝不误报缺失。"""
    expr = expr.strip()
    m = re.fullmatch(r"option<(.+)>", expr, re.S)
    outer_optional = bool(m)
    if m:
        expr = m.group(1).strip()
    # 顶层联合拆分（<>, [], {} 深度为零处的 |）
    parts, depth, cur = [], 0, ""
    for ch in expr:
        if ch in "<[({":
            depth += 1
        elif ch in ">])}":
            depth -= 1
        if ch == "|" and depth == 0:
            parts.append(cur.strip())
            cur = ""
        else:
            cur += ch
    parts.append(cur.strip())
    optional = outer_optional
    checkers = []
    literals = []
    for part in parts:
        if not part:
            continue
        low = part.lower()
        if low in ("none", "null"):
            optional = True
            continue
        m = re.fullmatch(r"option<(.+)>", part, re.S)
        if m:
            optional = True
            part = m.group(1).strip()
            low = part.lower()
        if re.fullmatch(r"record(<[^>]+>)?", part):
            checkers.append("record")
            continue
        if re.fullmatch(r"array(<.+?>)?", part, re.S):
            # 元素类型不递归验证（v1 边界，单独注明）
            checkers.append("array")
            continue
        if low in TYPE_IS:
            checkers.append(low)
            continue
        # 枚举字面量：引号字符串 / 数字 / true/false
        lm = re.fullmatch(r"'((?:[^'\\]|\\.)*)'|\"((?:[^\"\\]|\\.)*)\"", part)
        if lm:
            raw_lit = lm.group(1) if lm.group(1) is not None else lm.group(2)
            # 只处理反斜杠转义（\' \" \\ \n \t），其余字节原样——中文不被破坏
            raw_lit = re.sub(r"\\(.)", lambda m: {"'": "'", '"': '"', "\\": "\\", "n": "\n", "t": "\t"}.get(m.group(1), m.group(1)), raw_lit)
            literals.append(("string", raw_lit))
            continue
        if re.fullmatch(r"-?\d+", part):
            literals.append(("int", int(part)))
            continue
        if re.fullmatch(r"-?\d+\.\d+", part):
            literals.append(("float", float(part)))
            continue
        if low in ("true", "false"):
            literals.append(("bool", low == "true"))
            continue
        return (optional, None, None)  # 任一分支不可解析即整体不可解析
    if not checkers and not literals:
        return (optional, None, None)
    return (optional, sorted(set(checkers)), literals)


def split_field_def(defn):
    """从 DEFINE FIELD 定义拆出字段名、TYPE 表达式、有无 ASSERT。"""
    m = re.match(r"\s*DEFINE\s+FIELD\s+(?:IF\s+EXISTS\s+|OVERWRITE\s+)?(\S+)\s+ON\s+(?:TABLE\s+)?(\S+)(.*)", defn, re.S)
    if not m:
        return None
    name, rest = m.group(1), m.group(3)
    tm = re.search(r"\bTYPE\s+", rest)
    type_expr = None
    if tm:
        start = tm.end()
        # TYPE 表达式延伸到顶层 ASSERT/DEFAULT/VALUE/READONLY/PERMISSIONS/COMMENT/FLEXIBLE 或结尾
        end = len(rest)
        kw = re.compile(r"\s(ASSERT|DEFAULT|VALUE|READONLY|PERMISSIONS|COMMENT|FLEXIBLE)\b")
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
        self.max_rate = rate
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
        t0 = time.monotonic()
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                out = json.loads(r.read())
        except urllib.error.HTTPError as e:
            raise RuntimeError(f"HTTP {e.code}: {e.read()[:100]!r}")
        latency = time.monotonic() - t0
        # 单条超 2 秒自动降速（指数退避到最低 0.5/s）；快时缓慢恢复
        if latency > 2.0 and self.rate > 0.5:
            self.rate = max(0.5, self.rate / 2)
        elif latency < 0.5 and self.rate < self.max_rate:
            self.rate = min(self.max_rate, self.rate * 1.1)
        return out

    def sql_ok(self, q, ns=None, db=None):
        res = self.sql(q, ns, db)
        out = []
        for item in res:
            if item["status"] != "OK":
                raise RuntimeError(str(item.get("result"))[:120])
            out.append(item.get("result"))
        return out


def scan_table(scanner, ns, db, table, fields, schemafull, counts, deadline=None):
    """扫一张表。类型违例用服务端 type::is_* 计数；未知/缺失字段客户端按批核对。"""
    # 1) 服务端类型检查：每字段一条 count，合并一次请求。
    # 嵌套字段（a.b）与数组元素（tags[*]）：v1 不可按列地址验证，计入 unchecked，不静默跳过。
    stmts = []
    keys = []
    for f in fields:
        if "." in f["name"] or "[*]" in f["name"] or f["name"].endswith("]"):
            counts["fields_unchecked"] += 1
            continue
        if f["type"] is None:
            continue
        optional, checkers, literals = parse_type(f["type"])
        if checkers is None and literals is None:
            counts["fields_unparsed"] += 1
            continue
        if f["assert"]:
            counts["fields_unverifiable"] += 1  # TYPE 仍验证；ASSERT 只备案
        fname = escf(f["name"])
        conds = []
        for k in checkers or []:
            fn = TYPE_IS.get(k)
            if fn:
                conds.append(f"{fn}({fname})")
            elif k == "record":
                conds.append(f"type::is_record({fname})")
        if literals:
            lit_conds = []
            for lk, lv in literals:
                if lk == "string":
                    lit_conds.append(f"{fname} = {json.dumps(lv)}")
                elif lk == "bool":
                    lit_conds.append(f"{fname} = {'true' if lv else 'false'}")
                else:
                    lit_conds.append(f"{fname} = {lv}")
            conds.append("(" + " OR ".join(lit_conds) + ")")
        if not conds:
            if (checkers or []) != ["any"]:  # any 无违反可能，不计
                counts["fields_unparsed"] += 1
            continue
        # 只对非 NONE 值判类型——缺失统一由 missing-field 计数，不双报
        cond = f"{fname} IS NOT NONE AND NOT ({' OR '.join(conds)})"
        stmts.append(f"SELECT count() AS c FROM {esc(table)} WHERE {cond} GROUP ALL")
        keys.append(f["name"])
    if stmts:
        res = scanner.sql(";".join(stmts), ns, db)
        for fname, item in zip(keys, res):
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
    # id 游标分页：只取键名（object::keys）与必填字段的非空布尔——不读任何字段内容
    req_list = sorted(required_top)
    proj = ", ".join(f"{escf(r)} IS NOT NONE AS nn_{i}" for i, r in enumerate(req_list))
    proj = (", " + proj) if proj else ""
    missing_counts = {}
    unknown_fields = {}
    cursor = None
    prev_cursor = None
    while True:
        if deadline and time.time() > deadline:
            raise RuntimeError("time-capped-mid-table")
        prev_cursor = cursor
        where = f" WHERE id > {cursor}" if cursor else ""
        rows = scanner.sql_ok(
            f"SELECT id, object::keys($this) AS __keys{proj} FROM {esc(table)}{where} ORDER BY id LIMIT {scanner.batch}",
            ns, db)[0] or []
        if not rows:
            break
        for row in rows:
            keys = set(row.get("__keys") or [])
            if schemafull:
                for key in keys:
                    if key not in top_known:
                        unknown_fields[key] = unknown_fields.get(key, 0) + 1
            for i, req in enumerate(req_list):
                if req not in keys or not row.get(f"nn_{i}", False):
                    missing_counts[req] = missing_counts.get(req, 0) + 1
        counts["rows_scanned"] += len(rows)
        rid = rows[-1]["id"]
        if prev_cursor is not None and str(rid) == str(prev_cursor):
            raise RuntimeError(f"游标未前进（{rid}）——防死循环退出本表")
        # 返回的 id 已是 canonical 写法（特殊主键带 ⟨⟩），原样使用——
        # 再包反引号会变成另一个主键。数组/对象主键以结构化 JSON 返回，
        # 直接嵌入 SurrealQL 兼容字面量（数字/字符串/数组/对象/Bool/null 子集）。
        if isinstance(rid, str):
            cursor = rid
        else:
            cursor = f"{esc(table)}:{json.dumps(rid, ensure_ascii=False)}"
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
    ap.add_argument("--max-seconds", type=float, default=7200, help="总时长上限秒（默认 7200），到点安全退出保留状态")
    args = ap.parse_args()
    creds = json.loads(args.credentials.read_text())
    scanner = Scanner(args.endpoint, creds["user"], creds["password"], args.rate, args.batch)
    state = json.loads(args.state.read_text()) if args.state.is_file() else {"done": [], "violations": {}}
    done = set(tuple(x) for x in state["done"])
    state_violations = dict(state.get("violations", {}))

    report = {"tables_scanned": 0, "rows_scanned": 0, "fields_unverifiable": 0, "fields_unparsed": 0,
              "error_tables": [],
              "fields_unchecked": 0, "errors": 0, "violations_by_table": {}, "started": time.time()}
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
                if time.time() - report["started"] > args.max_seconds:
                    print(json.dumps({"status": "time-capped", "note": "达到时长上限，状态已保留可续跑"}), file=sys.stderr)
                    report["time_capped"] = True
                    break
                if (ns, db, table) in done:
                    continue
                counts = {"violations": [], "rows_scanned": 0, "errors": 0, "fields_unverifiable": 0, "fields_unparsed": 0, "fields_unchecked": 0}
                try:
                    tinfo = scanner.sql_ok(f"INFO FOR TABLE {esc(table)}", ns=ns, db=db)[0]
                    fields = []
                    for fdef in (tinfo.get("fields") or {}).values():
                        parsed = split_field_def(fdef)
                        if parsed:
                            fields.append(parsed)
                    table_def = (dbinfo.get("tables") or {}).get(table, "")
                    schemafull = "SCHEMAFULL" in table_def.upper()
                    scan_table(scanner, ns, db, table, fields, schemafull, counts,
                               deadline=report["started"] + args.max_seconds)
                except Exception as e:
                    counts["errors"] += 1
                    report["error_tables"].append({
                        "table": f"{ns}/{db}/{table}",
                        "category": categorize_error(e),
                        "detail": str(e)[:150],
                    })
                report["tables_scanned"] += 1
                report["rows_scanned"] += counts["rows_scanned"]
                report["errors"] += counts["errors"]
                report["fields_unverifiable"] += counts["fields_unverifiable"]
                report["fields_unparsed"] += counts.get("fields_unparsed", 0)
                report["fields_unchecked"] += counts.get("fields_unchecked", 0)
                if counts["violations"]:
                    key = f"{ns}/{db}/{table}"
                    report["violations_by_table"][key] = counts["violations"]
                    state_violations[key] = counts["violations"]
                # 出错表不标完成——下次续跑重扫；无错才入库
                if not counts["errors"]:
                    done.add((ns, db, table))
                # 状态原子落盘——中断续跑；违例累计保留，不因续跑丢失
                tmp = args.state.with_suffix(".tmp")
                tmp.write_text(json.dumps({"done": sorted([list(x) for x in done]),
                                           "violations": state_violations}))
                os.replace(tmp, args.state)
    for key, v in state_violations.items():
        report["violations_by_table"].setdefault(key, v)
    report["seconds"] = round(time.time() - report["started"], 1)
    report.pop("started")
    out = json.dumps(report, ensure_ascii=False, indent=1)
    if args.output:
        args.output.write_text(out)
    print(out)
    sys.exit(1 if report["errors"] else 0)


if __name__ == "__main__":
    main()
