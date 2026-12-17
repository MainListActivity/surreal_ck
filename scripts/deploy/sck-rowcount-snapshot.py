#!/usr/bin/env python3
"""sck-rowcount-snapshot.py —— 全库全表行数快照与对比（只读）。

用法:
  sck-rowcount-snapshot.py snap <输出文件>     # 逐库逐表 count，写 JSON
  sck-rowcount-snapshot.py diff <旧> <新>      # 对比两个快照，输出差异表名与差值

凭据从 /etc/surrealdb/surrealdb.env 读（SURREAL_USER/SURREAL_PASS），不回显。
行数会因正常写入变化：diff 报告的是差值，是否异常由操作者结合写入负载判断——
adopt 前后各 snap 一次，重叠期写入的表出现小差值是正常的；
业务静止的表差值必须为 0，schema 行不存在的表（缺失键）必须为空差异。
"""
import base64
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
    token = base64.b64encode(":".join(auth).encode()).decode()
    req = urllib.request.Request(
        ENDPOINT + "/sql", data=query.encode(),
        headers={"Authorization": "Basic " + token, "Accept": "application/json"},
        method="POST")
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        payload = json.loads(resp.read())
    out = []
    for part in payload:
        if part.get("status") == "OK":
            out.append(part.get("result"))
    return out


def namespaced(auth, ns, db, query, timeout=60):
    return sql(auth, f"USE NS {ns} DB {db}; {query}", timeout)


def snap(path):
    values = host_env(ENV_FILE)
    user = values.get("SURREAL_USER") or values.get("SURREAL_ROOT_USER")
    password = values.get("SURREAL_PASS") or values.get("SURREAL_ROOT_PASS")
    if not user or not password:
        print("FATAL: surrealdb.env 缺 root 凭据", file=sys.stderr)
        sys.exit(1)
    auth = (user, password)
    data = {}
    errors = []
    ns_rows = sql(auth, "INFO FOR ROOT;")
    namespaces = sorted((ns_rows[0][0] or {}).get("namespaces", {}).keys()) if ns_rows and ns_rows[0] else []
    for ns in namespaces:
        try:
            db_rows = namespaced(auth, ns, ns, "INFO FOR NAMESPACE;")
        except Exception as e:
            errors.append(f"{ns}: {e}")
            continue
        dbs = sorted((db_rows[0][1] or {}).get("databases", {}).keys()) if db_rows and len(db_rows[0]) > 1 else []
        for db in dbs:
            try:
                tb_rows = namespaced(auth, ns, db, "INFO FOR DATABASE;")
                tables = sorted((tb_rows[0][1] or {}).get("tables", {}).keys()) if tb_rows and len(tb_rows[0]) > 1 else []
            except Exception as e:
                errors.append(f"{ns}/{db}: {e}")
                continue
            for tb in tables:
                try:
                    r = namespaced(auth, ns, db, f"SELECT count() FROM `{tb}` GROUP ALL;")
                    count = (r[0][1] or [{}])[0].get("count", 0) if r and len(r[0]) > 1 else 0
                    data[f"{ns}/{db}/{tb}"] = count
                except Exception as e:
                    errors.append(f"{ns}/{db}/{tb}: {str(e)[:80]}")
    result = {"counts": data, "errors": errors}
    with open(path, "w") as f:
        json.dump(result, f, indent=1, sort_keys=True)
    print(f"snap: {len(data)} 表写入 {path}（错误 {len(errors)} 项）")
    for e in errors:
        print(f"  err: {e}")


def diff(old_path, new_path):
    old = json.load(open(old_path))["counts"]
    new = json.load(open(new_path))["counts"]
    keys = sorted(set(old) | set(new))
    rows = []
    for k in keys:
        o, n = old.get(k), new.get(k)
        if o != n:
            rows.append((k, o, n, (n or 0) - (o or 0)))
    if not rows:
        print("diff: 全库全表零差异")
        return
    print(f"diff: {len(rows)} 表有差异")
    for k, o, n, d in rows:
        tag = ""
        if o is None:
            tag = "（新增表）"
        elif n is None:
            tag = "（表消失）"
        print(f"  {k}: {o} -> {n} 差 {d:+d}{tag}")


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "snap":
        snap(sys.argv[2])
    elif len(sys.argv) == 4 and sys.argv[1] == "diff":
        diff(sys.argv[2], sys.argv[3])
    else:
        print(__doc__)
        sys.exit(2)
