#!/usr/bin/env python3
"""配额账本卡死巡检（只读）：state != ready 或 usage_trusted=false 持续两轮的库告警。

背景：DEFINE QUOTA 超时后账本可能永远停在 rebuilding，该库所有写入被拒；
恢复语句是 REBUILD QUOTA ON DATABASE `<db>`——本巡检只告警，绝不自动执行。

安全语义：
- 全程只用 surreal-ns 请求头，不发任何 USE 语句——USE 带库名会自动建库
  （executor.rs 实证），只读巡检绝不能在建库侧写。INFO FOR QUOTA ON DATABASE
  的 ON DATABASE 子句自带库名，不需要库上下文（drill 实证）。
- 持续判定：命中首轮只记入状态文件，次轮（5 分钟后）仍命中才告警——
  正常的重建窗口（DEFINE/REBUILD 执行中）不会超过一轮。
- 告警去重：每库每天一张 receipt，与 entitlement-patrol 同语义。
"""

import argparse
import base64
from datetime import datetime, timezone
import fcntl
from http.client import HTTPConnection
from importlib.machinery import SourceFileLoader
from importlib.util import module_from_spec, spec_from_loader
import json
from pathlib import Path
import sys

MAX_RESPONSE = 8_000_000


def read_env(path):
    values = {}
    for line in open(path):
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, raw = line.partition("=")
        values[key.strip()] = raw.strip().strip("'").strip('"')
    return values


def sql(port, auth, query, namespace="main", timeout=20):
    connection = HTTPConnection("127.0.0.1", port, timeout=timeout)
    try:
        connection.request("POST", "/sql", query, {
            "Authorization": auth, "Accept": "application/json",
            "Content-Type": "text/plain", "surreal-ns": namespace,
        })
        response = connection.getresponse()
        if response.status != 200:
            raise RuntimeError(f"patrol_http_{response.status}")
        body = response.read(MAX_RESPONSE + 1)
    finally:
        connection.close()
    if len(body) > MAX_RESPONSE:
        raise RuntimeError("patrol_response_limit")
    results = json.loads(body)
    if not isinstance(results, list) or any(r.get("status") != "OK" for r in results):
        raise RuntimeError(f"patrol_query_failed: {str(results)[:160]}")
    return [r["result"] for r in results]


def identifier(name):
    return "`" + name.replace("`", "\\`") + "`"


def scan(port, auth, namespace="main"):
    """返回 {db: {"state":…, "usage_trusted":…}}——只含状态异常的库。"""
    databases = sorted((sql(port, auth, "INFO FOR NAMESPACE;", namespace)[0] or {}).get("databases", {}))
    stuck = {}
    for db in databases:
        try:
            result = sql(port, auth, f"INFO FOR QUOTA ON DATABASE {identifier(db)} STRUCTURE;", namespace)[0]
        except RuntimeError as error:
            # 单库查询失败不拖垮整轮——但记入结果让巡检日志可见
            print(f"quota-patrol: {db} 查询失败 {str(error)[:120]}", file=sys.stderr)
            continue
        if not isinstance(result, dict):
            continue
        ledger = result.get("ledger") or {}
        state = ledger.get("state")
        trusted = ledger.get("usage_trusted")
        if state != "ready" or trusted is not True:
            stuck[db] = {"state": state, "usage_trusted": trusted,
                         "policy_present": result.get("policy") is not None}
    return stuck


def persistent(stuck, state_path):
    """连续两轮命中才返回——首轮只登记。状态文件 {db: first_seen_iso}。"""
    previous = {}
    if state_path.exists():
        try:
            previous = json.loads(state_path.read_text())
        except (json.JSONDecodeError, OSError):
            previous = {}
    now = datetime.now(timezone.utc)
    confirmed = {}
    current = {}
    for db, info in stuck.items():
        if db in previous:
            confirmed[db] = {**info, "first_seen": previous[db]}
            current[db] = previous[db]
        else:
            current[db] = now.isoformat().replace("+00:00", "Z")
    state_path.write_text(json.dumps(current, indent=1, sort_keys=True))
    return confirmed


def alerts(confirmed, now):
    for db, info in sorted(confirmed.items()):
        yield {
            "source": "surreal-ck-host",
            "key": f"quota-ledger-stuck:{db}:{now.date().isoformat()}",
            "severity": "warning",
            "title": f"配额账本卡死：main/{db}（state={info['state']}，写入被拒）",
            "detail": {
                "environment": "production",
                "database": f"main/{db}",
                "ledger": {"state": info["state"], "usage_trusted": info["usage_trusted"]},
                "first_seen": info["first_seen"],
                "recovery": "新开一个 root 会话，同一条 query 里只 USE NS main;（不选 database），"
                        "然后 REBUILD QUOTA ON DATABASE `<db>`;。不能用已经选了 database 的会话；"
                        "大库超时就原样再跑一次。",
                "note": "drill 实证（fcb44d9，2M 行 kill -9 中断形态）：选了 database 的会话执行 REBUILD "
                        "被围栏预检 quota_ledger_unavailable 拒绝；USE NS-only 会话可恢复。"
                        "本巡检只读不自动修复。",
            },
            "occurred_at": now.isoformat().replace("+00:00", "Z"),
        }


def deliver(state_dir, planned, send):
    state_dir.mkdir(exist_ok=True, parents=True)
    failed = False
    with (state_dir / "lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        for alert in planned:
            receipt = state_dir / (alert["key"].replace("/", "_") + ".receipt")
            if receipt.exists():
                continue
            try:
                send(alert)
                receipt.touch()
            except (OSError, RuntimeError, ValueError):
                print(f"quota-ledger-patrol delivery failed: {alert['key']}", file=sys.stderr)
                failed = True
    if failed:
        raise RuntimeError("patrol_delivery_failed")


def load_ops_alert(path):
    loader = SourceFileLoader("sck_ops_alert", path)
    module = module_from_spec(spec_from_loader(loader.name, loader))
    loader.exec_module(module)
    return module


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db-env", required=True)
    parser.add_argument("--ops-env", required=True)
    parser.add_argument("--state-dir", required=True, type=Path)
    parser.add_argument("--port", type=int, default=8000)
    parser.add_argument("--namespace", default="main")
    parser.add_argument("--ops-alert-bin", default="/usr/local/sbin/sck-ops-alert")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()
    stage = "config"
    try:
        ops = load_ops_alert(args.ops_alert_bin)
        env = read_env(args.db_env)
        user = env.get("SURREAL_USER") or env.get("SURREAL_ROOT_USER")
        password = env.get("SURREAL_PASS") or env.get("SURREAL_ROOT_PASS")
        if not user or not password or ":" in user:
            raise ValueError("db.env 缺 root 凭据")
        auth = "Basic " + base64.b64encode(f"{user}:{password}".encode()).decode()
        config = None if args.dry_run else ops.company_config(read_env(args.ops_env))
        if not args.dry_run and not config:
            raise ValueError("ops-alert 公司出口未配置")
        stage = "read"
        stuck = scan(args.port, auth, args.namespace)
        args.state_dir.mkdir(exist_ok=True, parents=True)
        confirmed = persistent(stuck, args.state_dir / "stuck-ledgers.json")
        now = datetime.now(timezone.utc)
        planned = list(alerts(confirmed, now))
        print(json.dumps({
            "stuck_now": sorted(stuck), "confirmed": sorted(confirmed),
            "alert_keys": [a["key"] for a in planned],
        }, ensure_ascii=False), flush=True)
        if not args.dry_run and planned:
            stage = "company_alert"
            deliver(args.state_dir, planned, lambda a: ops.send_company(config, a))
    except (OSError, RuntimeError, ValueError, KeyError, AttributeError) as error:
        print(f"quota-ledger-patrol {stage} failed: {type(error).__name__} {str(error)[:120]}",
              file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
