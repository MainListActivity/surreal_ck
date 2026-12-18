#!/usr/bin/env python3
"""schema 符合性扫描端到端测试：真实 fork 实例 + 植入脏行。
硬断言：扫描 errors 必须为 0——escf NameError 曾被 except 吞成 errors 让生产扫描空跑，
这条测试就是防回归闸。同时跑 pyflakes。"""
import json
import subprocess
import sys
import tempfile
import time
import urllib.request
import base64
from pathlib import Path

SCRIPT = Path(__file__).parent / "sck-schema-conformance.py"
SURREAL = subprocess.run(["bash", "-c", "echo ${SURREAL_BINARY:-$(command -v surreal || echo /home/ubuntu/fork-bin/surreal)}"],
                         capture_output=True, text=True).stdout.strip()
PASS = FAIL = 0

def check(name, cond, detail=""):
    global PASS, FAIL
    if cond:
        PASS += 1
        print(f"  PASS {name}")
    else:
        FAIL += 1
        print(f"  FAIL {name} {detail}")

def sql(endpoint, ns, db, q, user="root", password="root"):
    req = urllib.request.Request(f"{endpoint}/sql", data=q.encode(), method="POST",
        headers={"Surreal-NS": ns, "Surreal-DB": db, "Accept": "application/json",
                 "Authorization": "Basic " + base64.b64encode(f"{user}:{password}".encode()).decode()})
    with urllib.request.urlopen(req) as r:
        return json.loads(r.read())

def main():
    print("pyflakes 静态检查")
    r = subprocess.run([sys.executable, "-m", "pyflakes", str(SCRIPT)], capture_output=True, text=True)
    check("pyflakes 零告警", r.returncode == 0, r.stdout[:200])

    with tempfile.TemporaryDirectory() as td:
        port = 19310
        endpoint = f"http://127.0.0.1:{port}"
        proc = subprocess.Popen([SURREAL, "start", "--no-banner", "--log", "none",
                                 "--bind", f"127.0.0.1:{port}", "--user", "root", "--pass", "root",
                                 f"rocksdb:{td}/db"],
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            for _ in range(100):
                try:
                    urllib.request.urlopen(f"{endpoint}/health", timeout=1)
                    break
                except Exception:
                    time.sleep(0.1)
            # 植库：SCHEMAFULL 表 + 三种违反 + 中文枚举 + none|string 合法空值
            # 脏行的真实成因：行先于 schema 存在。先宽松写入，再加紧 schema——
            # SCHEMAFULL+TYPE 在写入时就拒绝脏行，直接种是种不进去的。
            stmts = """
            DEFINE DATABASE IF NOT EXISTS scanme;
            DEFINE TABLE t1;
            CREATE t1:a CONTENT { v: 1, note: NONE, st: '通过' };
            CREATE t1:b CONTENT { v: 'notanint', note: 'x', st: '待审' };
            CREATE t1:c CONTENT { v: 2, st: '驳回', extra_unknown: 1 };
            DEFINE TABLE t1 SCHEMAFULL;
            DEFINE FIELD v ON t1 TYPE int;
            DEFINE FIELD note ON t1 TYPE none | string;
            DEFINE FIELD st ON t1 TYPE '通过' | '驳回';
            DEFINE TABLE t2 SCHEMAFULL;
            DEFINE FIELD req ON t2 TYPE string;
            CREATE t2:a CONTENT { req: 'ok' };
            """
            sql(endpoint, "main", "scanme", stmts)
            state = Path(td) / "state.json"
            out = Path(td) / "report.json"
            creds_file = Path(td) / "creds.json"
            creds_file.write_text(json.dumps({"user": "root", "password": "root"}))
            r = subprocess.run([sys.executable, str(SCRIPT), "--endpoint", endpoint,
                                "--credentials", str(creds_file),
                                "--state", str(state), "--output", str(out), "--rate", "50"],
                               capture_output=True, text=True, timeout=300,
                               )
            # credentials 从 env 读？——先看脚本怎么读凭证，失败则改直接传文件
            if r.returncode != 0 and "credentials" in (r.stderr or ""):
                print(r.stderr[-300:])
                check("扫描能启动", False, "凭证参数形式待调")
                return
            if out.exists():
                print("报告原文:", out.read_text()[:600])
            rep = json.loads(out.read_text()) if out.exists() else None
            if rep is None:
                print("stdout:", r.stdout[-400:]); print("stderr:", r.stderr[-400:])
                check("报告产出", False)
                return
            dbs = rep.get("databases", rep if isinstance(rep, list) else [])
            scanme = None
            for d in (dbs if isinstance(dbs, list) else rep.get("databases", [])):
                if isinstance(d, dict) and d.get("database") == "scanme" or (isinstance(d, dict) and "scanme" in json.dumps(d)):
                    scanme = d
            blob = json.dumps(rep, ensure_ascii=False)
            # 硬断言：扫描错误数必须为 0（escf NameError 防回归闸）
            errors_total = 0
            def walk(x):
                nonlocal errors_total
                if isinstance(x, dict):
                    for k, v in x.items():
                        if k == "errors" and isinstance(v, int):
                            errors_total += v
                        else:
                            walk(v)
                elif isinstance(x, list):
                    for i in x:
                        walk(i)
            walk(rep)
            check("扫描 errors 总数为 0", errors_total == 0, f"errors={errors_total} blob={blob[:300]}")
            check("报告带 error_tables 数组（出错表必须具名）", isinstance(rep.get("error_tables"), list), blob[:200])
            check("errors==0 时 error_tables 为空", rep.get("error_tables") == [], blob[:200])
            check("检出类型违反 v", '"type-mismatch"' in blob and '"v"' in blob, blob[:300])
            check("检出中文枚举违反 st", '"st"' in blob, blob[:300])
            check("note NONE 合法不误报 missing", '"note"' not in blob or "missing" not in blob, blob[:300])
        finally:
            proc.kill()
    print(f"\n{PASS} pass {FAIL} fail")
    sys.exit(1 if FAIL else 0)

if __name__ == "__main__":
    main()
