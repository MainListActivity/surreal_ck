#!/usr/bin/env python3
"""sck-rowcount-snapshot.py —— 全库全表行数+主键指纹快照与对比（严格只读）。

用法:
  sck-rowcount-snapshot.py snap <输出文件>     # 逐库逐表 count + 主键首尾各 50 哈希，写 JSON
  sck-rowcount-snapshot.py diff <旧> <新>      # 对比两个快照，输出差异表名与差值

安全语义（维护者校正）：
  - USE 只带 NS、不带 DB——fork executor.rs 实证：USE 带库名会自动创建不存在的库，
    「只读」脚本绝不能在建库侧写。列库用 USE NS + INFO FOR NAMESPACE。
  - 任何一条查询返回 ERR 都记入 errors 且 snap 以非零状态退出；行数宁可缺记不可记错。
  - diff 时任一快照 errors 非空即拒绝报告通过。
  - 库/表名一律反引号转义。
  - 主键核对：每表按 id 正序前 50 + 倒序前 50，只存 sha256 哈希，不输出 ID 原文。
  - 凭据从 /etc/surrealdb/surrealdb.env 读（SURREAL_USER/PASS 或 ROOT 变体），不回显。
"""
import base64
import hashlib
import json
import sys
import urllib.request

ENV_FILE = "/etc/surrealdb/surrealdb.env"
ENDPOINT = "http://127.0.0.1:8000"


def host_env(path):
    values = {}
    for line in open(path):
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, raw = line.partition("=")
        values[key.strip()] = raw.strip().strip("'").strip('"')
    return values


def sql_parts(auth, query, timeout=30):
    """返回保序 parts 列表：[{"ok":True,"result":...} | {"ok":False,"error":...}]。
    批处理按位置对齐结果， ERR 必须占位——丢弃会让后续语句的结果错位（静默记错行数）。"""
    token = base64.b64encode(":".join(auth).encode()).decode()
    req = urllib.request.Request(
        ENDPOINT + "/sql", data=query.encode(),
        headers={"Authorization": "Basic " + token, "Accept": "application/json"},
        method="POST")
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        payload = json.loads(resp.read())
    parts = []
    for part in payload:
        if part.get("status") == "OK":
            parts.append({"ok": True, "result": part.get("result")})
        else:
            parts.append({"ok": False, "error": str(part.get("result") or part.get("status") or part)[:200]})
    return parts


def sql(auth, query, timeout=30):
    """返回 (results, errors)——只用于单语句或不要求位置对齐的探测。"""
    parts = sql_parts(auth, query, timeout)
    return [p["result"] for p in parts if p["ok"]], [p["error"] for p in parts if not p["ok"]]


def quote(name):
    return "`" + name.replace("`", "\\`") + "`"


def snap(path):
    values = host_env(ENV_FILE)
    user = values.get("SURREAL_USER") or values.get("SURREAL_ROOT_USER")
    password = values.get("SURREAL_PASS") or values.get("SURREAL_ROOT_PASS")
    if not user or not password:
        print("FATAL: surrealdb.env 缺 root 凭据", file=sys.stderr)
        sys.exit(1)
    auth = (user, password)
    counts, keyhashes, errors = {}, {}, []

    res, errs = sql(auth, "INFO FOR ROOT;")
    errors += [f"root: {e}" for e in errs]
    namespaces = sorted((res[0] or {}).get("namespaces", {}).keys()) if res and res[0] else []
    for ns in namespaces:
        try:
            # 只 USE NS——绝不带 DB，避免 USE 自动建库（executor.rs 实证行为）
            db_res, db_errs = sql(auth, f"USE NS {quote(ns)}; INFO FOR NAMESPACE;")
            errors += [f"{ns}: {e}" for e in db_errs]
        except Exception as e:
            errors.append(f"{ns}: {e}")
            continue
        dbs = sorted((db_res[1] or {}).get("databases", {}).keys()) if len(db_res) > 1 and db_res[1] else []
        for db in dbs:
            try:
                tb_res, tb_errs = sql(auth, f"USE NS {quote(ns)} DB {quote(db)}; INFO FOR DATABASE;")
                errors += [f"{ns}/{db}: {e}" for e in tb_errs]
                tables = sorted((tb_res[1] or {}).get("tables", {}).keys()) if len(tb_res) > 1 and tb_res[1] else []
            except Exception as e:
                errors.append(f"{ns}/{db}: {str(e)[:120]}")
                continue
            # 读库前复查它仍存在（维护者要求）：USE 带 DB 会自动建库（executor.rs 实证），
            # 若库在列库后被删，这里必须跳过而不是重建一个空库。
            try:
                recheck, rc_errs = sql(auth, f"USE NS {quote(ns)}; INFO FOR NAMESPACE;")
                errors += [f"{ns}/{db} 复查: {e}" for e in rc_errs]
                still = sorted((recheck[1] or {}).get("databases", {}).keys()) if len(recheck) > 1 and recheck[1] else []
                if db not in still:
                    errors.append(f"{ns}/{db}: 读前复查时已不存在——跳过（避免 USE 重建已删除的库）")
                    continue
            except Exception as e:
                errors.append(f"{ns}/{db} 复查失败: {str(e)[:120]}——跳过")
                continue
            # 按库合并批：每批 25 张表（每表 count+正序键+倒序键 3 语句，一批 76 语句一次往返）。
            # 生产实证逐表一发要约两万次请求；合并后 6900 表规模约 2.5 分钟。
            BATCH = 25
            for batch_start in range(0, len(tables), BATCH):
                batch = tables[batch_start:batch_start + BATCH]
                stmts = [f"USE NS {quote(ns)} DB {quote(db)};"]
                for tb in batch:
                    stmts.append(f"SELECT count() FROM {quote(tb)} GROUP ALL;")
                    stmts.append(f"SELECT id FROM {quote(tb)} ORDER BY id ASC LIMIT 50;")
                    stmts.append(f"SELECT id FROM {quote(tb)} ORDER BY id DESC LIMIT 50;")
                try:
                    parts = sql_parts(auth, " ".join(stmts), timeout=300)
                except Exception as e:
                    for tb in batch:
                        errors.append(f"{ns}/{db}/{tb}: {str(e)[:120]}")
                    continue
                if len(parts) != 1 + 3 * len(batch):
                    for tb in batch:
                        errors.append(f"{ns}/{db}/{tb}: 批返回 {len(parts)} 段 != 预期 {1 + 3 * len(batch)}——结果无法对齐，整批记错")
                    continue
                if not parts[0]["ok"]:
                    for tb in batch:
                        errors.append(f"{ns}/{db}/{tb}: USE 失败 {parts[0]['error']}")
                    continue
                for i, tb in enumerate(batch):
                    key = f"{ns}/{db}/{tb}"
                    cpart, apart, dpart = parts[1 + 3 * i], parts[2 + 3 * i], parts[3 + 3 * i]
                    if not cpart["ok"]:
                        errors.append(f"{key}: {cpart['error']}")
                        continue
                    crows = cpart["result"] or []
                    counts[key] = crows[0].get("count", 0) if crows and isinstance(crows[0], dict) else 0
                    fparts = []
                    for direction, p in (("ASC", apart), ("DESC", dpart)):
                        if not p["ok"]:
                            errors.append(f"{key} keys-{direction}: {p['error']}")
                            continue
                        rows = p["result"] or []
                        fparts.append("".join(str(x.get("id", "")) for x in rows if isinstance(x, dict)))
                    keyhashes[key] = hashlib.sha256("|".join(fparts).encode()).hexdigest()
    result = {"counts": counts, "keyhashes": keyhashes, "errors": errors}
    with open(path, "w") as f:
        json.dump(result, f, indent=1, sort_keys=True)
    print(f"snap: {len(counts)} 表写入 {path}（错误 {len(errors)} 项）")
    for e in errors[:20]:
        print(f"  err: {e}")
    if errors:
        sys.exit(1)


def diff(old_path, new_path):
    old_doc = json.load(open(old_path))
    new_doc = json.load(open(new_path))
    bad = False
    for label, doc in ((old_path, old_doc), (new_path, new_doc)):
        if doc.get("errors"):
            print(f"拒绝通过: {label} 快照含 {len(doc['errors'])} 项采集错误——行数可能缺记，先解决再比")
            bad = True
    if bad:
        sys.exit(1)
    old, new = old_doc["counts"], new_doc["counts"]
    keys = sorted(set(old) | set(new))
    rows = []
    for k in keys:
        o, n = old.get(k), new.get(k)
        keydiff = old_doc.get("keyhashes", {}).get(k) != new_doc.get("keyhashes", {}).get(k)
        if o != n or keydiff:
            rows.append((k, o, n, (n or 0) - (o or 0), keydiff))
    if not rows:
        print("diff: 全库全表零差异（行数与主键指纹一致）")
        return
    print(f"diff: {len(rows)} 表有差异")
    for k, o, n, d, kd in rows:
        tag = ""
        if o is None:
            tag = "（新增表）"
        elif n is None:
            tag = "（表消失）"
        ktag = " 主键指纹变" if kd else ""
        print(f"  {k}: {o} -> {n} 差 {d:+d}{tag}{ktag}")


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "snap":
        snap(sys.argv[2])
    elif len(sys.argv) == 4 and sys.argv[1] == "diff":
        diff(sys.argv[2], sys.argv[3])
    else:
        print(__doc__)
        sys.exit(2)
