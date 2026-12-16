#!/usr/bin/env python3
"""备份编排器（纯数据库写静止屏障版，方案 A）。

一致性模型：屏障是唯一真理点。`ALTER SYSTEM QUIESCE WRITES` 激活即拒一切
新写 commit（数据库层强制，与客户端无关），并等在途写归零后才应答——导出
期间数据库无任何写入提交，逻辑导出一致性由此成立。不做任何网络层手术：
不改 Caddyfile、不动 iptables、不停后端/owner、不断开连接——读取、LIVE、
已有连接全程保持，写入得到数据库层的明确拒绝。

失败语义：
- 屏障激活失败（fork 过旧/凭证无效/存在第二写入者）→ 不备份，非零退出
- 导出超时（硬上限，默认 20s——低于心跳老化阈值 ~25s，超时即会有恢复噪音）
  → 立即解除屏障、杀掉备份进程、不上传、非零退出
- 屏障令牌首尾不等（lease 过期/被解除/第二写入者加入）→ 不放行、归档作废
- canary 探测到写入落地或屏障失效 → 同上
- 编排器崩溃 → lease 到期（300s）自动解除，单调时钟保证不可复活

凭证安全：凭证只从 0600 JSON 文件读入内存，绝不进进程参数、不写盘、不记日志。
curl 调用统一经 stdin 传 SQL、-K - 传凭证，本机其他用户 ps 不可见。
"""
import argparse
import http.client
import json
import os
import secrets
import signal
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request

CANARY_NS = "main"
CANARY_DB = "sck_backup_canary"
CANARY_TABLE = "probe"


def monotonic():
    return time.monotonic()


class Db:
    """最小 HTTP /sql 客户端：凭证只存内存，请求经 urllib（无进程参数泄漏面）。"""

    def __init__(self, endpoint, user, password, timeout=30):
        self.endpoint = endpoint.rstrip("/")
        self.user = user
        self.password = password
        self.timeout = timeout

    def sql(self, text, ns=None, db=None, timeout=None):
        req = urllib.request.Request(
            self.endpoint + "/sql",
            data=text.encode(),
            headers={
                "Accept": "application/json",
                **({"surreal-ns": ns} if ns else {}),
                **({"surreal-db": db} if db else {}),
            },
            method="POST",
        )
        import base64
        req.add_header(
            "Authorization",
            "Basic " + base64.b64encode(f"{self.user}:{self.password}".encode()).decode(),
        )
        with urllib.request.urlopen(req, timeout=timeout or self.timeout) as resp:
            body = json.loads(resp.read())
        return body

    def export_db(self, ns, db, out_path, timeout=300):
        import base64
        req = urllib.request.Request(self.endpoint + "/export", method="GET")
        req.add_header("surreal-ns", ns)
        req.add_header("surreal-db", db)
        req.add_header(
            "Authorization",
            "Basic " + base64.b64encode(f"{self.user}:{self.password}".encode()).decode(),
        )
        # 0600：导出含数据明文
        fd = os.open(out_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "wb") as stream:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                while True:
                    chunk = resp.read(1 << 20)
                    if not chunk:
                        break
                    stream.write(chunk)
        return os.path.getsize(out_path)


def statements_ok(body):
    return isinstance(body, list) and any(item.get("status") == "OK" for item in body)


def first_error(body):
    if isinstance(body, list):
        for item in body:
            if item.get("status") != "OK":
                return str(item.get("result", item.get("status")))[:200]
    return None


def load_credentials(path):
    with open(path) as stream:
        data = json.load(stream)
    return data["user"], data["password"]


def quiesce_arm(db, timeout_s, lease_s):
    body = db.sql(f"ALTER SYSTEM QUIESCE WRITES TIMEOUT {timeout_s}s LEASE {lease_s}s;", timeout=timeout_s + 20)
    token = None
    if isinstance(body, list) and body and isinstance(body[0].get("result"), int):
        token = body[0]["result"]
    if token is None:
        raise RuntimeError(f"屏障激活未应答整数令牌：{str(body)[:200]}")
    return token


def quiesce_release(db):
    try:
        db.sql("ALTER SYSTEM UNQUIESCE;", timeout=10)
        return True
    except Exception:
        return False


def ensure_canary_store(db):
    """屏障前预热：建 canary 库并写一行——首写引导慢路径不占屏障期。"""
    db.sql(f"DEFINE DATABASE IF NOT EXISTS {CANARY_DB};", ns=CANARY_NS, timeout=15)
    # 表可能以未知 schema 残留（历史版本）——重建为无模式，canary 行不承载数据
    db.sql(f"REMOVE TABLE IF EXISTS {CANARY_TABLE}; DEFINE TABLE {CANARY_TABLE};", ns=CANARY_NS, db=CANARY_DB, timeout=15)
    db.sql(f"UPSERT {CANARY_TABLE}:warmup SET at = time::now();", ns=CANARY_NS, db=CANARY_DB, timeout=15)


def probe_write(db):
    """canary 写探测：'refused'（明确拒绝）/ 'landed'（落库=屏障失效铁证）/ 'unknown'。"""
    try:
        body = db.sql(
            f"CREATE {CANARY_TABLE} SET at = time::now();",
            ns=CANARY_NS, db=CANARY_DB, timeout=8,
        )
        text = json.dumps(body)
        if "writes are quiesced" in text or "NotExecuted" in text:
            return "refused"
        err = first_error(body)
        if err is None and statements_ok(body):
            return "landed"
        if "quiesced" in text:
            return "refused"
        return "unknown"
    except Exception:
        return "unknown"


def cmd_run(args):
    user, password = load_credentials(args.quiesce_credentials)
    db = Db(args.endpoint, user, password, timeout=40)

    timing = {}
    failures = []

    def bail(msg):
        failures.append(msg)
        print(json.dumps({"error": msg, "stage": "preflight"}), file=sys.stderr)
        raise SystemExit(2)

    # ---- 预检（全部只读）----
    try:
        body = db.sql("INFO FOR ROOT;", timeout=10)
        if not statements_ok(body):
            bail(f"凭证或连通性预检失败：{str(body)[:150]}")
    except Exception as exc:
        bail(f"数据库不可达：{exc}")

    try:
        ensure_canary_store(db)
    except Exception as exc:
        bail(f"canary 预热失败：{exc}")

    # ---- 备份子进程先起：屏障前准备（进程启动+目录快照，可达十余秒）不消耗写暂停预算 ----
    notify = args.notify
    approved_path = notify + ".approved"
    ready_path = notify + ".ready"
    armed_path = notify + ".armed"
    for path in (notify, approved_path, ready_path, armed_path):
        try:
            os.unlink(path)
        except FileNotFoundError:
            pass
    env = dict(os.environ)
    env["NOTIFY"] = notify
    spawn_at = monotonic()
    backup = subprocess.Popen(
        args.backup_command,
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        start_new_session=True,
    )
    print(json.dumps({"event": "spawned", "at": spawn_at}, ensure_ascii=False), file=sys.stderr)

    # ---- 等就绪标记：备份进程完成屏障前准备才写。超时/早夭→不武装、零影响退出 ----
    ready_deadline = monotonic() + args.ready_timeout
    while not os.path.exists(ready_path):
        if backup.poll() is not None:
            print(json.dumps({"error": f"备份进程在就绪前退出 rc={backup.returncode}——屏障从未武装，零影响",
                              "stage": "pre-arm"}))
            sys.exit(2)
        if monotonic() >= ready_deadline:
            try:
                os.killpg(backup.pid, signal.SIGKILL)
            except (ProcessLookupError, PermissionError):
                pass
            print(json.dumps({"error": f"备份进程 {args.ready_timeout}s 内未就绪——屏障从未武装，零影响",
                              "stage": "pre-arm"}))
            sys.exit(2)
        time.sleep(0.5)

    print(json.dumps({"event": "ready", "at": monotonic()}, ensure_ascii=False), file=sys.stderr)

    # ---- 臂屏障 ----
    fence_on = monotonic()
    timing["fence_on"] = fence_on
    try:
        token = quiesce_arm(db, args.quiesce_timeout, args.quiesce_lease)
    except Exception as exc:
        try:
            os.killpg(backup.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            pass
        bail(f"屏障激活失败（fork 过旧/第二写入者/存储异常）：{exc}")
    print(json.dumps({"event": "armed", "token": token}, ensure_ascii=False), file=sys.stderr)
    # 武装标记：备份进程见到它才开始导出——导出绝不在屏障覆盖外开始
    with open(armed_path, "w") as stream:
        stream.write("armed\n")
    print(json.dumps({"event": "armed-file-written", "at": monotonic()}, ensure_ascii=False), file=sys.stderr)

    state = {"stop": False, "canary_bad": [], "canary_unknown": 0, "probes": 0}

    def canary_loop():
        while not state["stop"]:
            verdict = probe_write(db)
            state["probes"] += 1
            if verdict == "landed":
                state["canary_bad"].append(("landed", monotonic()))
            elif verdict == "unknown":
                state["canary_unknown"] += 1
            time.sleep(2)

    canary = threading.Thread(target=canary_loop, daemon=True)
    canary.start()

    # ---- 监控：导出完成标记 / 硬上限 / 子进程早夭 ----
    export_done_at = None
    hard_capped = False
    while True:
        if os.path.exists(notify):
            export_done_at = monotonic()
            break
        if backup.poll() is not None and not os.path.exists(notify):
            # 备份进程死了且没有完成标记
            break
        if monotonic() - fence_on > args.hard_cap:
            hard_capped = True
            break
        time.sleep(0.5)

    # ---- 硬上限：立即解除屏障、杀备份、判失败 ----
    if hard_capped:
        quiesce_release(db)
        state["stop"] = True
        try:
            os.killpg(backup.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            pass
        backup.wait()
        timing["unfenced"] = monotonic()
        timing["backup_rc"] = -9
        timing["invalidated"] = f"导出超出硬上限 {args.hard_cap}s——写暂停已达心跳老化阈值边缘，主动解除判失败"
        print(json.dumps(timing))
        sys.exit(3)

    # ---- 令牌核验（解除之前）----
    token2 = None
    verify_error = None
    try:
        token2 = quiesce_arm(db, 5, args.quiesce_lease)
    except Exception as exc:
        verify_error = str(exc)
    continuity = token2 == token and token2 is not None

    # ---- 解除屏障（核验后立即，写暂停最小化）----
    released = quiesce_release(db)
    timing["unfenced"] = monotonic()
    state["stop"] = True
    canary.join(timeout=5)

    # ---- 判定与放行 ----
    problems = []
    if not continuity:
        problems.append(f"屏障令牌首尾不等（{token} vs {token2}）：lease 过期/被解除/第二写入者——归档作废")
    if verify_error and token2 is None:
        problems.append(f"令牌核验重发失败：{verify_error[:120]}")
    if state["canary_bad"]:
        problems.append(f"canary 探测到写入落地 {len(state['canary_bad'])} 次——屏障失效铁证")
    if export_done_at is None:
        problems.append("备份进程未写出导出完成标记")

    if not problems:
        # 核验通过才放行
        with open(approved_path, "w") as stream:
            stream.write(json.dumps({"token": token, "at": time.time()}))
        os.chmod(approved_path, 0o600)

    # ---- 等备份进程收尾（加密上传在屏障外）----
    try:
        backup.wait(timeout=args.backup_timeout)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(backup.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            pass
        problems.append("备份进程收尾超时")
    rc = backup.returncode if backup.returncode is not None else -1
    timing["backup_rc"] = rc
    timing["export_done"] = export_done_at
    timing["fence_seconds"] = round(timing["unfenced"] - fence_on, 2)
    timing["canary_probes"] = state["probes"]
    timing["canary_refused_unknown"] = state["canary_unknown"]
    timing["quiesce_token_start"] = token
    timing["quiesce_token_end"] = token2
    timing["unfence_ok"] = released

    if rc != 0:
        problems.append(f"备份进程退出码 {rc}")
    if problems:
        timing["invalidated"] = "; ".join(problems)
        print(json.dumps(timing))
        sys.exit(4)
    print(json.dumps(timing))
    sys.exit(0)


def main():
    parser = argparse.ArgumentParser(description="备份编排（纯写静止屏障）")
    sub = parser.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("run")
    p.add_argument("--endpoint", default="http://127.0.0.1:8000")
    p.add_argument("--quiesce-credentials", required=True)
    p.add_argument("--notify", required=True)
    p.add_argument("--quiesce-timeout", type=int, default=30)
    p.add_argument("--quiesce-lease", type=int, default=300)
    p.add_argument("--hard-cap", type=int, default=20)
    p.add_argument("--backup-timeout", type=int, default=1800)
    p.add_argument("--ready-timeout", type=int, default=180)
    p.add_argument("backup_command", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    if args.backup_command and args.backup_command[0] == "--":
        args.backup_command = args.backup_command[1:]
    if not args.backup_command:
        print("缺备份命令", file=sys.stderr)
        sys.exit(2)
    cmd_run(args)


if __name__ == "__main__":
    main()
