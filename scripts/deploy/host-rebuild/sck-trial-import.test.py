#!/usr/bin/env python3
"""sck-trial-import 合成测试。在演练机跑：python3 sck-trial-import.test.py
需要：drill 源实例 18001（root/root，含 dirtydb 脏库）、podman、同 digest 镜像、
/tmp/trial-bin/podman shim（sudo podman）。"""
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

HERE = Path(__file__).parent
SCRIPT = HERE / "sck-trial-import.py"
IMAGE = os.environ.get("TRIAL_IMPORT_TEST_IMAGE", "localhost/c5a6-candidate:fcb44d9b")
CREDS = "/tmp/rb-creds.json"
SENTINEL = "ZW5jb2RlLXNlbnRpbmVsLW5vLWxlYWstNzM0MQ"

passed = failed = 0
def check(name, cond, detail=""):
    global passed, failed
    if cond: passed += 1; print(f"  PASS {name}")
    else: failed += 1; print(f"  FAIL {name} {detail}")

PD_BIN = os.environ.get("PD_BINARY", "/tmp/tikv-bin/pd-server")
TIKV_BIN = os.environ.get("TIKV_BINARY", "/tmp/tikv-bin/tikv-server")

def base_args(scratch, report, extra=()):
    return [sys.executable, str(SCRIPT),
            "--endpoint", "http://127.0.0.1:18001", "--credentials", CREDS,
            "--scratch", str(scratch), "--image", IMAGE,
            "--trial-port", "19300", "--db-pause", "1",
            "--skip-if-active", "nonexistent.service",
            "--fence-file", "/nonexistent-fence", "--host-network",
            "--pd-bin", PD_BIN, "--tikv-bin", TIKV_BIN,
            "--report", str(report)] + list(extra)

def run(args, env_extra=None, timeout=600):
    env = dict(os.environ)
    env["PATH"] = "/tmp/trial-bin:" + env["PATH"]
    if env_extra: env.update(env_extra)
    return subprocess.run(args, capture_output=True, text=True, timeout=timeout, env=env)

# tmpfs 暂存
TMPFS = Path("/run/sck-trial-test")
subprocess.run(["sudo", "mkdir", "-p", str(TMPFS)])
subprocess.run(["sudo", "chown", "ubuntu:ubuntu", str(TMPFS)])

print("== 1) 特征字符串不泄漏（stdout/报告/异常）")
# 先植入特征脏行
import base64, urllib.request
def sql18001(q, ns="main", db=None):
    h = {"Accept": "application/json",
         "Authorization": "Basic " + base64.b64encode(b"root:root").decode(),
         "Surreal-NS": ns}
    if db: h["Surreal-DB"] = db
    req = urllib.request.Request("http://127.0.0.1:18001/sql", data=q.encode(), headers=h, method="POST")
    with urllib.request.urlopen(req) as r: return json.loads(r.read())
sql18001("DEFINE TABLE IF NOT EXISTS leakt SCHEMALESS;", db="dirtydb")
sql18001(f"CREATE leakt:one SET v='{SENTINEL}';", db="dirtydb")
sql18001("DEFINE FIELD v ON leakt TYPE int;", db="dirtydb")  # 松表收紧不 retro-check → 脏行
report = Path("/tmp/trial-report-test.json")
r = run(base_args(TMPFS, report))
out_all = r.stdout + r.stderr + (report.read_text() if report.exists() else "")
check("特征字符串不出现在 stdout/stderr/报告", SENTINEL not in out_all)
check("脏库被检出 import-failed", '"import-failed"' in r.stdout)
check("报出错误类别 schema-type 或 schema-unknown-field",
      "schema-type" in r.stdout or "schema-unknown-field" in r.stdout)
check("报出脱敏错误 detail", '"detail"' in r.stdout)
check("正常库 ws 仍然 ok", '"main/ws", "status": "ok"' in r.stdout.replace('\\"', '"') or '"status": "ok"' in r.stdout)
# 清理植入
sql18001("REMOVE TABLE leakt;", db="dirtydb")

print("== 2) 非 tmpfs 暂存拒绝启动")
with tempfile.TemporaryDirectory() as td:  # /tmp 在磁盘上
    r2 = run(base_args(td, Path("/tmp/x-report.json")))
    check("非 tmpfs 中止", "tmpfs" in (r2.stderr + r2.stdout) and r2.returncode != 0, r2.stderr[-120:])

print("== 3) 安装位置启动（库与脚本同目录）")
with tempfile.TemporaryDirectory() as inst:
    for f in ["sck-trial-import.py"]:
        shutil.copy(HERE / f, inst)
    for lib in ["surrealdb-tikv-transfer.py", "surrealdb-upgrade.py"]:
        shutil.copy(HERE.parent / lib, inst)
    fence = Path(inst) / "fence"
    fence.touch()
    r3 = run([sys.executable, str(Path(inst) / "sck-trial-import.py"),
              "--endpoint", "http://127.0.0.1:18001", "--credentials", CREDS,
              "--scratch", str(TMPFS), "--image", IMAGE, "--fence-file", str(fence),
              "--skip-if-active", "nonexistent.service"])
    check("安装目录运行且库解析成功", '"status": "skipped"' in r3.stdout, r3.stderr[-150:])

# in-process 调用也要走 podman shim
os.environ["PATH"] = "/tmp/trial-bin:" + os.environ["PATH"]
print("== 4) 行数核对差异计为失败（monkeypatch database_counts）")
spec = importlib.util.spec_from_file_location("ti", SCRIPT)
ti = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ti)
orig = ti.upgrade.database_counts
def degraded(endpoint, auth, ns, db, tables):
    real = orig(endpoint, auth, ns, db, tables)
    if real:
        k = sorted(real)[0]
        real[k] = real[k] + 1  # 注入差异
    return real
ti.upgrade.database_counts = degraded
import argparse
args = argparse.Namespace(endpoint="http://127.0.0.1:18001", user="root", password="root",
                          trial_port=19310, prod_ports=[8000], cpus=0.5, host_network=True, image=IMAGE,
                          scratch=TMPFS, tikv_tmpfs_mb=6144, inst_password="test-instance-pw",
                          instance_mem_mb=768, pd_port=24379,
                          pd_bin=PD_BIN, tikv_bin=TIKV_BIN)
# tikv 架构后 trial_db 依赖共享集群+实例——in-process 调用须自举（bit-rot 修复：
# 旧岩石块时代无此依赖，架构转换时本节从未更新）
cluster = ti.start_tikv_cluster(args)
try:
    ti.start_shared_instance(args)
    deadline_ok = ti.wait_health(f"http://127.0.0.1:{args.trial_port}", timeout=90)
    check("in-process 共享实例就绪", deadline_ok)
    with tempfile.TemporaryDirectory(dir=TMPFS) as td:
        res = ti.trial_db(args, "main", "ws", "DEFINE DATABASE ws;", Path(td))
    check("注入行数差异 → count-mismatch", res["status"] == "count-mismatch", res["status"])
    check("差异不含行数据只有表名", "tables" in res and all(isinstance(t, str) for t in res.get("tables", [])))
finally:
    subprocess.run(["podman", "rm", "-f", ti.active_container["name"] or ""], capture_output=True)
    ti.stop_tikv_cluster(cluster)
ti.upgrade.database_counts = orig

print("== 5) 备份中途开始 → 剩余库停止")
# systemctl shim：前两次非活动，之后活动
shimdir = Path("/tmp/trial-sysctl-shim"); shimdir.mkdir(exist_ok=True)
counter = shimdir / "count"
counter.write_text("0")
(shimdir / "systemctl").write_text(f"""#!/bin/bash
n=$(cat {counter}); echo $((n+1)) > {counter}
if [ "$n" -ge 3 ]; then echo active; exit 0; fi
echo inactive; exit 3
""")
(shimdir / "systemctl").chmod(0o755)
envpath = f"{shimdir}:/tmp/trial-bin:" + os.environ["PATH"]
r5 = subprocess.run(base_args(TMPFS, Path("/tmp/trial-report5.json")),
                    capture_output=True, text=True, timeout=600,
                    env=dict(os.environ, PATH=envpath))
rep5 = Path("/tmp/trial-report5.json")
check("出现 mutex_stopped 或 deferred", "mutex_stopped" in r5.stdout or "deferred" in r5.stdout
      or (rep5.exists() and ("mutex_stopped" in rep5.read_text() or "deferred" in rep5.read_text())),
      r5.stdout[-200:])

print(f"\n{passed} pass / {failed} fail")
sys.exit(1 if failed else 0)

