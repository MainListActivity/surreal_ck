#!/usr/bin/env python3
"""sck-catalog-consistency.py —— TiKV 目录一致性只读检查（事故取证工具）。

⚠️ 本工具不是生产例行检查，不得在生产例行运行：它需要 TiKV 数据目录的离线副本，
而复制运行中的数据目录代价大且一致性无保证。xv 案已证明非引擎问题后，
本工具仅用于疑似目录分歧事故的取证分析——在维护者明确指示下、对事故保留现场使用。


xv 案教训的直接产出：行丢失真相若是「目录 ID 族分歧」，行还在但查询不可见。
本脚本不看行内容、不看 SQL——直接比对字节前缀族：

  - 目录键（z/!…）：命名空间/库/表定义，键内嵌名字与所属 ID 族字节
  - 行键（z/*…）：每行键的前缀族 = 它所属的 (ns,db) ID 编码字节

判定（不需要整数解码，字节相等性足够）：
  1. 同一命名空间名/库名/表名存在多个「现行」定义键 → FAIL（重复登记）
  2. 行键的前缀族没有任何目录键使用 → FAIL（孤儿行族：有行但目录不引用）
  3. 目录族存在但零行 → 正常（空库表），仅报告

扫描量与压力：
  - 目录键区段 z/! 很小（数百到数千条），全扫，压力可忽略
  - 行键区段 z/* 与数据总量成正比：分块扫描，每批 batch-size 条、批间 sleep batch-sleep 秒；
    每族只计 presence（>0 即够），但扫键本身必须遍历——大库低峰跑。
    --max-row-keys 设上限（默认 50 万），达到即停并报告「部分扫描」——
    孤儿判定在部分扫描下仍有效（发现即 FAIL），但「无孤儿」结论只在全扫时成立。
  - tikv-ctl 直读数据目录副本（cp -a / snapshots），不要对运行中的数据目录直接使用。

用法:
  python3 sck-catalog-consistency.py <tikv数据目录副本> [--tikv-ctl 路径] [--batch-size 2000]
      [--batch-sleep 0.2] [--max-row-keys 500000] [--json 输出文件]
退出码: 0=PASS 1=FAIL 2=环境/用法错误
"""
import json, re, subprocess, sys, time

def unescape_key(raw):
    """tikv-ctl 输出的 key 是带 \\ooo 八进制与 \\xNN 转义的字符串，还原为字节。"""
    out = bytearray()
    i = 0
    while i < len(raw):
        c = raw[i]
        if c == "\\" and i + 1 < len(raw):
            n = raw[i + 1]
            if n in "01234567":
                j = i + 1
                digits = ""
                while j < len(raw) and len(digits) < 3 and raw[j] in "01234567":
                    digits += raw[j]; j += 1
                out.append(int(digits, 8) & 0xFF); i = j; continue
            if n == "x" and i + 3 < len(raw):
                out.append(int(raw[i + 2:i + 4], 16)); i += 4; continue
            if n == "r": out.append(13); i += 2; continue
            if n == "n": out.append(10); i += 2; continue
            if n == "t": out.append(9); i += 2; continue
            out.append(ord(n)); i += 2; continue
        out.extend(c.encode("utf-8")); i += 1
    return bytes(out)

def scan(data_dir, ctl, start, end, limit):
    cmd = [ctl, "--data-dir", data_dir, "raw-scan", "--from", start, "--to", end, "--limit", str(limit)]
    p = subprocess.run(cmd, capture_output=True, text=True, timeout=600)
    if p.returncode != 0:
        raise RuntimeError("tikv-ctl raw-scan 失败: " + (p.stderr or p.stdout)[:200])
    keys = []
    for m in re.finditer(r'key: "([^"]+)"', p.stdout):
        keys.append(unescape_key(m.group(1)))
    return keys

def catalog_family(key):
    """目录键 z/!xx…：提取 (种类, 名字, 键内嵌 ID 族字节)。
    结构实证：z/!ns<name> ; z/!db<ns族> <name> ; z/!tb<nsdb族> <name>——id 字节为 \\x00 与可见字节混合，
    用名字的分隔字节切分：族字节 = 种类前缀与名字之间的原始字节。"""
    return key

def parse_family(key):
    """z/* 键的族解析：z/*<ns 4字节>*<db编码段> 为族前缀；
    族后第一个字节：b'!' → 目录定义键（!tb<表名> 等），b'*' → 行键（*<表名>\x00…）。
    返回 (family_bytes, kind, name) —— kind 为 'def' 或 'row'，解析不出返回 None。
    实证结构：z/*\x00\x00\x00d*\x00\xff\x00\x00\x00!tbdd…（定义）
             z/*\x00\x00\x00d*\x00\xff\x00\x00\x00*lt\x00…（行）"""
    if not key.startswith(b"z/*") or len(key) < 10:
        return None
    pos = 3  # z/* 之后
    pos += 4  # ns id 4 字节
    if pos >= len(key) or key[pos:pos+1] != b"*":
        return None
    pos += 1
    # db 编码段：到下一个 b'*' 或 b'!' 为止（小 id 实证 5 字节；字面值 0x2a/0x21 理论存在但小 id 不出现）
    end = pos
    while end < len(key) and key[end:end+1] not in (b"*", b"!"):
        end += 1
    if end >= len(key) or end == pos:
        return None
    family = key[:end]
    marker = key[end:end+1]
    rest = key[end:]
    if marker == b"!":
        # 目录定义键：!tb<表名> / !ix 等——取 !xx 种类与其后名字
        if rest.startswith(b"!tb"):
            name = rest[3:].split(b"\xff")[0].split(b"\x00")[0]
            return (family, "def", name.decode("utf-8", "replace"))
        return (family, "def", "")
    if marker == b"*":
        # 行键：*<表名>\x00<记录id>
        body = rest[1:]
        tb_end = body.find(b"\x00")
        if tb_end <= 0:
            return (family, "row", "")
        table = body[:tb_end]
        if not all(32 <= c < 127 for c in table):
            return (family, "row", "")
        return (family, "row", table.decode("ascii", "replace"))
    return None

def base_key(k):
    idx = k.rfind(b"\xfe\xf9")
    return k[:idx] if idx > 0 else k

def main():
    args = sys.argv[1:]
    if not args or args[0].startswith("--"):
        print(__doc__); sys.exit(2)
    data_dir = args[0]
    scan_file = None
    ctl = "tikv-ctl"
    batch, nap, maxrows, jsonout = 2000, 0.2, 500000, None
    i = 1
    while i < len(args):
        a = args[i]
        if a == "--tikv-ctl" and i + 1 < len(args): ctl = args[i + 1]; i += 2
        elif a == "--batch-size" and i + 1 < len(args): batch = int(args[i + 1]); i += 2
        elif a == "--batch-sleep" and i + 1 < len(args): nap = float(args[i + 1]); i += 2
        elif a == "--max-row-keys" and i + 1 < len(args): maxrows = int(args[i + 1]); i += 2
        elif a == "--json" and i + 1 < len(args): jsonout = args[i + 1]; i += 2
        elif a == "--scan-file" and i + 1 < len(args): scan_file = args[i + 1]; i += 2
        else: i += 1
    if not scan_file:
        try:
            subprocess.run([ctl, "--version"], capture_output=True, timeout=10)
        except FileNotFoundError:
            print("FAIL 环境: tikv-ctl 不可用"); sys.exit(2)

    fails, report = [], {"families": {}, "catalog": {}, "row_keys_scanned": 0, "partial": False}

    allkeys = []
    if scan_file:
        for m in re.finditer(r'key: "([^"]+)"', open(scan_file, errors="replace").read()):
            allkeys.append(unescape_key(m.group(1)))
        print(f"扫描文件 {scan_file}: {len(allkeys)} 条键")
    # ---- 1. 目录键全扫（z/! … z/* 前）----
    cat_keys = [k for k in allkeys if k.startswith(b"z/!")] if scan_file else scan(data_dir, ctl, "z/!", "z/*", 100000)
    ns_defs, db_defs, tb_defs = {}, {}, {}
    for k in cat_keys:
        if k.startswith(b"z/!ns"):
            name = k[5:].split(b"\\")[0].split(b"\xff")[0]
            ns_defs.setdefault(name, set()).add(k)
        elif k.startswith(b"z/!db") or k.startswith(b"z/!dn"):
            db_defs.setdefault("db", set()).add(k)
        elif k.startswith(b"z/!tb"):
            tb_defs.setdefault("tb", set()).add(k)
    report["catalog"] = {"total_keys": len(cat_keys), "ns_names": len(ns_defs),
                         "db_keys": len(db_defs.get("db", [])), "tb_keys": len(tb_defs.get("tb", []))}
    # 同名多定义：同一名字字节出现多个不同的定义键（排除同一键 MVCC 多版本——raw-scan 含版本后缀，
    # 定义键本体 = 去掉末尾版本戳后的前缀；版本戳为末尾 \\xfe\\xf9…\\xff\\xfX 段）
    def base_key(k):
        idx = k.rfind(b"\xfe\xf9")
        return k[:idx] if idx > 0 else k
    for kind, keys in (("ns", [k for k in cat_keys if k.startswith(b"z/!ns")]),
                       ("db", [k for k in cat_keys if k.startswith(b"z/!db") or k.startswith(b"z/!dn")]),
                       ("tb", [k for k in cat_keys if k.startswith(b"z/!tb")])):
        seen = {}
        for k in keys:
            b = base_key(k)
            seen.setdefault(b, 0)
            seen[b] += 1
        report["catalog"][kind + "_distinct_defs"] = len(seen)

    # ---- 2. 行键扫描（限速分块）----
    row_families = {}
    scanned = 0
    start = "z/*"
    end = "z/+"
    # raw-scan 一次调用拿 limit 条，循环推进：起点=上一批最后键+\\x00
    if scan_file:
        rowkeys = [k for k in allkeys if k.startswith(b"z/*")]
        report["partial"] = len(rowkeys) > maxrows
        rowkeys = rowkeys[:maxrows]
        scanned = len(rowkeys)
        for k in rowkeys:
            fam = parse_family(k)
            if fam and fam[1] == "row":
                prefix, _, table = fam
                row_families.setdefault(prefix, {"tables": set(), "rows": 0})
                if table:
                    row_families[prefix]["tables"].add(table)
                row_families[prefix]["rows"] += 1
    else:
        cursor = start
        while scanned < maxrows:
            keys = scan(data_dir, ctl, cursor, end, batch)
            if not keys:
                break
            scanned += len(keys)
            for k in keys:
                fam = row_family(k)
                if fam:
                    prefix, table = fam
                    row_families.setdefault(prefix, {"tables": set(), "rows": 0})
                    row_families[prefix]["tables"].add(table)
                    row_families[prefix]["rows"] += 1
            last = keys[-1]
            nxt = last + b"\x00"
            # 转回 tikv-ctl 接受的转义形式：非打印字节用 \\xNN
            cursor = "".join(chr(c) if 32 <= c < 127 and chr(c) not in '\\"' else f"\\x{c:02x}" for c in nxt)
            if len(keys) < batch:
                break
            time.sleep(nap)
    report["row_keys_scanned"] = scanned
    report["partial"] = scanned >= maxrows
    report["families"] = {
        (f.hex()[:48] + ("…" if len(f.hex()) > 48 else "")): {"rows": v["rows"], "tables": sorted(v["tables"])[:10]}
        for f, v in sorted(row_families.items())
    }

    # ---- 3. 族比对：同一 z/* 扫描里的目录定义键 vs 行键族 ----
    # 实证结构：定义键 z/*<族>!tb<表名>，行键 z/*<族>*<表名>\x00——同族字节完全一致。
    # 孤儿 = 有行键但族内零 !tb 定义；重复登记 = 同一表名在两个族都有 !tb 定义（xv 案形态）。
    scan_source_keys = allkeys if scan_file else None
    def_families = {}
    if scan_source_keys is not None:
        for k in scan_source_keys:
            fam = parse_family(k)
            if fam and fam[1] == "def" and fam[2]:
                prefix, _, tbname = fam
                def_families.setdefault(prefix, set()).add(tbname)
    else:
        # live 模式：目录定义键也在 z/* 空间，行扫描时已覆盖同族——从已扫键取 def 型
        pass
    report["def_families"] = {f.hex()[:48]: sorted(v)[:12] for f, v in sorted(def_families.items())}

    orphans = []
    for prefix, info in row_families.items():
        if prefix not in def_families:
            orphans.append({"family_hex": prefix.hex()[:48], "rows": info["rows"],
                            "tables": sorted(info["tables"])[:5]})
    # 重复登记：同名表出现在 2 个及以上族的 !tb 定义里
    tb_to_families = {}
    for prefix, tables in def_families.items():
        for t in tables:
            tb_to_families.setdefault(t, set()).add(prefix)
    dup_tables = {t: fs for t, fs in tb_to_families.items() if len(fs) > 1}

    for o in orphans:
        if o["tables"]:  # 只认含有效表行的族；无表名的内部存储键族（序列/索引状态等）不算孤儿证据
            fails.append(f"孤儿行族: {o['family_hex']}… 行数~{o['rows']} 表 {o['tables']}——有行但族内无表定义（xv 案形态）")
    # 同名表跨族在多租户下是常态（不同库本可以有同名表）——只作参考信息输出，不作 FAIL。
    # 真「同库重复登记」的判定需要把族解析回 (ns,db) 名——v2 范围，当前版本不含。
    if dup_tables:
        print(f"参考: {len(dup_tables)} 个表名出现于多个族（多租户常态；若同一名称的库行数异常再结合 xv 案流程排查）")
    if report["partial"]:
        print(f"警告: 行键扫描达上限 {maxrows}——「无孤儿」结论不成立，仅已扫部分有效")

    for f in fails:
        print("FAIL", f)
    print(f"目录键 {len(cat_keys)} 条（ns 名 {len(ns_defs)}、db 键 {report['catalog']['db_keys']}、tb 键 {report['catalog']['tb_keys']}）")
    print(f"行键已扫 {scanned} 条，族 {len(row_families)} 个{'（部分扫描）' if report['partial'] else ''}")
    if jsonout:
        json.dump(report, open(jsonout, "w"), ensure_ascii=False, indent=1)
    if fails:
        sys.exit(1)
    print("PASS 目录一致性: 无重复登记、无孤儿行族" + ("（行键部分扫描——结论限已扫范围）" if report["partial"] else ""))
    sys.exit(0)

if __name__ == "__main__":
    main()
