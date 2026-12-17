#!/usr/bin/env python3
"""恢复侧脏行隔离：把导出文件按 schema 过滤成「干净导入 + 脏行隔离」两个文件。

用法：恢复前对每库的 <i>.import.surql 执行：
  sck-import-filter.py --input 0.import.surql --schema schema.json \
      --clean 0.clean.surql --dirty 0.dirty.surql
schema.json 由 INFO FOR TABLE 逐表导出（见操作单）。无法解析的行保守进脏文件——
宁可误隔离也不让整库失败。脏行绝不进导入流；恢复后由维护者人工核对处置。
"""
import argparse
import json
from pathlib import Path
import re
import sys

_TOKEN_RE = re.compile(rb"""(?:'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|[\[\]{}(),:]|[^\s\[\]{}(),:"']+)""")


def split_rows(data):
    """按 -- TABLE DATA 分节产出 (table, [row_bytes])——复用行计数同款深度跟踪。"""
    sections = []
    table = None
    depth = 0
    in_string = None
    cur = None
    rows = []
    pos = 0
    i = 0
    lines = data.split(b"\n")
    # 简化：整文件字符级扫描（导出文件为机器生成，格式规整）
    text = data
    p = 0
    n = len(text)
    state_str = None
    def skip_ws(p):
        while p < n and text[p:p+1].isspace():
            p += 1
        return p
    p = 0
    markers = []
    # 找节标题
    for m in re.finditer(rb"^-- TABLE DATA: (\S+)\s*$", data, re.M):
        markers.append((m.start(), m.group(1).decode()))
    markers.append((len(data), None))
    for idx in range(len(markers) - 1):
        start, tname = markers[idx]
        end = markers[idx + 1][0]
        seg = data[start:end]
        rows = extract_rows(seg)
        sections.append((tname, rows))
    return sections


def extract_rows(seg):
    """从一节中提取 INSERT 数组的顶层对象字节段。"""
    rows = []
    depth = 0
    in_str = None
    row_start = None
    i = 0
    n = len(seg)
    started = False
    while i < n:
        ch = seg[i:i+1]
        if in_str:
            if ch == b"\\":
                i += 2
                continue
            if ch == in_str:
                in_str = None
            i += 1
            continue
        if ch in (b"'", b'"'):
            in_str = ch
            i += 1
            continue
        if ch == b"[":
            depth += 1
            started = True
            i += 1
            continue
        if ch == b"{":
            if depth == 1 and started and row_start is None:
                row_start = i
            depth += 1
            i += 1
            continue
        if ch == b"}":
            depth -= 1
            if depth == 1 and row_start is not None:
                rows.append(seg[row_start:i + 1])
                row_start = None
            i += 1
            continue
        if ch == b"]":
            depth -= 1
            if depth == 0:
                started = False
            i += 1
            continue
        i += 1
    return rows


def parse_fields(row):
    """解析行对象顶层字段为 {name: (kind, raw)}。kind: string/int/float/bool/none/datetime/object/array/record/other"""
    body = row[1:-1]
    fields = {}
    depth = 0
    in_str = None
    i = 0
    n = len(body)
    key = None
    val_start = None
    parts = []
    cur_key = None
    # 扫描 key: value 对
    while i < n:
        ch = body[i:i+1]
        if in_str:
            if ch == b"\\":
                i += 2
                continue
            if ch == in_str:
                in_str = None
            i += 1
            continue
        if ch in (b"'", b'"'):
            in_str = ch
            i += 1
            continue
        if ch in (b"[", b"{"):
            depth += 1
            i += 1
            continue
        if ch in (b"]", b"}"):
            depth -= 1
            i += 1
            continue
        if ch == b":" and depth == 0 and cur_key is None:
            #  preceding token is key
            j = i - 1
            while j >= 0 and body[j:j+1].isspace():
                j -= 1
            kend = j + 1
            if body[j:j+1] in (b"'", b'"'):
                q = body[j:j+1]
                j -= 1
                while j >= 0 and body[j:j+1] != q:
                    j -= 1
                kstart = j + 1
                cur_key = body[kstart:kend - 1].decode("utf-8", "replace")
            else:
                while j >= 0 and not body[j:j+1].isspace() and body[j:j+1] not in b",{":
                    j -= 1
                cur_key = body[j + 1:kend].decode("utf-8", "replace").strip("`")
            val_start = i + 1
            i += 1
            continue
        if ch == b"," and depth == 0:
            if cur_key is not None:
                fields[cur_key] = classify(body[val_start:i].strip())
                cur_key = None
            i += 1
            continue
        i += 1
    if cur_key is not None:
        fields[cur_key] = classify(body[val_start:].strip())
    return fields


def classify(raw):
    if not raw:
        return ("other", raw)
    if raw in (b"NONE", b"NULL", b"none", b"null"):
        return ("none", raw)
    if raw in (b"true", b"false"):
        return ("bool", raw)
    if raw[:1] in (b"'", b'"'):
        if len(raw) > 2 and raw[1:2] in (b"d",):
            pass
        return ("string", raw)
    if raw[:2] in (b'd"', b"d'"):
        return ("datetime", raw)
    if re.match(rb"^-?\d+$", raw):
        return ("int", raw)
    if re.match(rb"^-?\d+\.\d+(dec)?$", raw) or re.match(rb"^-?\d+(\.\d+)?[eE]", raw):
        return ("float", raw)
    if raw[:1] == b"[":
        return ("array", raw)
    if raw[:1] == b"{":
        return ("object", raw)
    if re.match(rb"^[a-zA-Z_][a-zA-Z0-9_]*:", raw) or re.match(rb"^[a-zA-Z_][a-zA-Z0-9_]*\\?`", raw):
        return ("record", raw)
    if raw[:1] == b"u" and len(raw) > 2 and raw[1:2] in (b"'", b'"'):
        return ("uuid", raw)
    return ("other", raw)


def type_ok(kind, optional, checkers):
    if kind == "none":
        return optional
    for base in checkers:
        if base == "any":
            return True
        if base == kind:
            return True
        if base == "number" and kind in ("int", "float"):
            return True
        if base == "float" and kind == "int":
            return True
        if base == "record" and kind == "record":
            return True
    return False


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--input", required=True, type=Path)
    ap.add_argument("--schema", required=True, type=Path, help='{"table":{"schemafull":bool,"fields":{"name":{"type":"int","optional":false,"checkers":["int"]}}}}')
    ap.add_argument("--clean", required=True, type=Path)
    ap.add_argument("--dirty", required=True, type=Path)
    args = ap.parse_args()
    schema = json.loads(args.schema.read_text())
    data = args.input.read_bytes()
    head, cur = [], None
    # 保留 DEFINE/头部：-- TABLE DATA 之前的全部内容
    first_marker = re.search(rb"^-- TABLE DATA: ", data, re.M)
    prefix = data[:first_marker.start()] if first_marker else data
    sections = split_rows(data)
    clean_out = [prefix]
    dirty_out = ["-- 隔离脏行：不符合 schema 或无法解析——不进入导入流，人工核对处置\n".encode()]
    stats = {"clean": 0, "dirty": 0, "unparseable": 0, "tables": {}}
    for table, rows in sections:
        tschema = schema.get(table)
        clean_rows, dirty_rows = [], []
        for row in rows:
            try:
                fields = parse_fields(row)
            except Exception:
                dirty_rows.append(row)
                stats["unparseable"] += 1
                continue
            bad = False
            if tschema:
                if tschema.get("schemafull"):
                    known = {k.split(".")[0] for k in tschema["fields"]} | {"id"}
                    if any(k not in known for k in fields):
                        bad = True
                for fname, fdef in tschema["fields"].items():
                    if "." in fname:
                        continue
                    kind_raw = fields.get(fname)
                    if kind_raw is None:
                        if not fdef.get("optional"):
                            bad = True  # 必填缺失
                        continue
                    kind, _raw = kind_raw
                    if fdef.get("checkers") and not type_ok(kind, fdef.get("optional", False), fdef["checkers"]):
                        bad = True
            (dirty_rows if bad else clean_rows).append(row)
        stats["tables"][table] = {"clean": len(clean_rows), "dirty": len(dirty_rows)}
        stats["clean"] += len(clean_rows)
        stats["dirty"] += len(dirty_rows)
        header = f"\n-- TABLE DATA: {table}\n".encode()
        if clean_rows:
            clean_out.append(header)
            clean_out.append(b"INSERT [" + b", ".join(clean_rows) + b"];\n")
        if dirty_rows:
            dirty_out.append(header)
            dirty_out.append(b"INSERT [" + b", ".join(dirty_rows) + b"];\n")
    args.clean.write_bytes(b"".join(clean_out))
    args.dirty.write_bytes(b"".join(dirty_out))
    print(json.dumps({"status": "ok", **stats}))


if __name__ == "__main__":
    main()
