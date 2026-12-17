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


def sql(auth, query, timeout=30):
    """返回 (results, errors)：逐语句保留 OK 结果与 ERR 原文，不静默吞错。"""
    token = base64.b64encode(":".join(auth).encode()).decode()
    req = urllib.request.Request(
        ENDPOINT + "/sql", data=query.encode(),
        headers={"Authorization": "Basic " + token, "Accept": "application/json"},
        method="POST")
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        payload = json.loads(resp.read())
    results, errors = [], []
    for part in payload:
        if part.get("status") == "OK":
            results.append(part.get("result"))
        else:
            errors.append(str(part.get("result") or part.get("status") or part)[:200])
    return results, errors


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
            for tb in tables:
                key = f"{ns}/{db}/{tb}"
                try:
                    r, qerrs = sql(auth,
                        f"USE NS {quote(ns)} DB {quote(db)}; SELECT count() FROM {quote(tb)} GROUP ALL;",
                        timeout=60)
                    errors += [f"{key}: {e}" for e in qerrs]
                    count = (r[1] or [{}])[0].get("count", 0) if len(r) > 1 and r[1] else 0
                    counts[key] = count
                    # 主键首尾各 50 的哈希指纹——不存 ID 原文
                    fparts = []
                    for direction in ("ASC", "DESC"):
                        try:
                            kr, kerrs = sql(auth,
                                f"USE NS {quote(ns)} DB {quote(db)}; SELECT id FROM {quote(tb)} ORDER BY id {direction} LIMIT 50;",
                                timeout=60)
                            errors += [f"{key} keys-{direction}: {e}" for e in kerrs]
                            rows = kr[1] if len(kr) > 1 and kr[1] else []
                            fparts.append("".join(str(x.get("id", "")) for x in rows if isinstance(x, dict)))
                        except Exception as e:
                            errors.append(f"{key} keys-{direction}: {str(e)[:120]}")
                    keyhashes[key] = hashlib.sha256("|".join(fparts).encode()).hexdigest()
                except Exception as e:
                    errors.append(f"{key}: {str(e)[:120]}")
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
