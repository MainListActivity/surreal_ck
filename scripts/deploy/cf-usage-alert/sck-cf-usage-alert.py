#!/usr/bin/env python3
"""Cloudflare 免费档用量告警：查询 GraphQL Analytics，按阈值写公司 ops_alert。

每 15 分钟由 systemd timer 触发。读取当天（UTC）全账号 Workers 请求数、
按脚本拆分的用量、KV 写次数；越过 warn/critical 阈值时通过
sck-ops-alert 的公司通道写 ops_alert。同一（指标, 级别, UTC 日期）一天只发一次，
去重凭据存于 state 目录。

凭据与内部标识全部来自 env 文件，脚本本身不含账号 ID。
GraphQL 查询失败时发一条自身告警（同样按天去重，不刷屏）；KV 查询失败只降级，
不阻塞 Workers 告警。
"""

from __future__ import annotations

import argparse
import importlib.machinery
import importlib.util
import json
import sys
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

GRAPHQL_URL = "https://api.cloudflare.com/client/v4/graphql"
TIMEOUT_SECONDS = 20

DEFAULT_ENV_FILE = "/etc/surreal-ck-cf-usage-alert/cf-usage-alert.env"
DEFAULT_OPS_ENV_FILE = "/etc/surreal-ck-cf-usage-alert/ops-alert.env"
DEFAULT_STATE_DIR = "/var/lib/surreal-ck-cf-usage-alert"
DEFAULT_OPS_ALERT_BIN = "/usr/local/sbin/sck-ops-alert"

SOURCE = "surreal-ck-host"

WORKERS_QUERY = """
query ($accountTag: String!, $start: Time!, $end: Time!) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      workersInvocationsAdaptive(
        filter: { datetime_geq: $start, datetime_lt: $end }
        limit: 100
        orderBy: [sum_requests_DESC]
      ) {
        dimensions { scriptName }
        sum { requests }
      }
    }
  }
}
"""

KV_QUERY_TEMPLATE = """
query ($accountTag: String!, $start: Time!, $end: Time!) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      %(dataset)s(
        filter: { datetime_geq: $start, datetime_lt: $end }
        limit: 1000
      ) {
        count
        dimensions { actionType }
      }
    }
  }
}
"""


def read_env(path):
    values = {}
    try:
        text = Path(path).read_text(encoding="utf-8")
    except FileNotFoundError:
        return values
    for line in text.splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        key = key.strip().removeprefix("export ").strip()
        values[key] = value.strip().strip('"').strip("'")
    return values


def graphql(token, query, variables, opener=None):
    opener = opener or urllib.request.urlopen
    body = json.dumps({"query": query, "variables": variables}).encode()
    request = urllib.request.Request(
        GRAPHQL_URL,
        data=body,
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
        },
    )
    with opener(request, timeout=TIMEOUT_SECONDS) as response:
        payload = json.loads(response.read().decode())
    return payload


class QueryError(Exception):
    pass


def workers_usage(token, account_id, start, end, opener=None):
    payload = graphql(
        token,
        WORKERS_QUERY,
        {"accountTag": account_id, "start": start, "end": end},
        opener,
    )
    errors = payload.get("errors")
    if errors:
        raise QueryError(errors[0].get("message", "graphql error"))
    accounts = (payload.get("data") or {}).get("viewer", {}).get("accounts") or []
    if not accounts:
        raise QueryError("accounts empty in graphql response")
    rows = accounts[0].get("workersInvocationsAdaptive") or []
    usage = {}
    for row in rows:
        script = (row.get("dimensions") or {}).get("scriptName") or "(unknown)"
        usage[script] = (row.get("sum") or {}).get("requests") or 0
    return usage


def kv_usage(token, account_id, start, end, dataset, opener=None):
    query = KV_QUERY_TEMPLATE % {"dataset": dataset}
    payload = graphql(
        token,
        query,
        {"accountTag": account_id, "start": start, "end": end},
        opener,
    )
    errors = payload.get("errors")
    if errors:
        raise QueryError(errors[0].get("message", "graphql error"))
    accounts = (payload.get("data") or {}).get("viewer", {}).get("accounts") or []
    if not accounts:
        raise QueryError("accounts empty in graphql response")
    rows = accounts[0].get(dataset) or []
    # 形态与生产 probe-worker 已验证的查询一致：按 actionType 维度分组计数。
    totals = {"reads": 0, "writes": 0}
    for row in rows:
        action = (row.get("dimensions") or {}).get("actionType") or ""
        count = row.get("count") or 0
        if action == "write":
            totals["writes"] += count
        elif action == "read":
            totals["reads"] += count
    return totals


def load_ops_alert_module(path):
    loader = importlib.machinery.SourceFileLoader("sck_ops_alert", path)
    module = importlib.util.module_from_spec(
        importlib.machinery.ModuleSpec("sck_ops_alert", loader)
    )
    loader.exec_module(module)
    return module


def level_for(pct, warn_pct, critical_pct):
    # 公司 ops_alert severity 枚举只有 critical/warning/info——阈值档 warn 映射 warning。
    if pct >= critical_pct:
        return "critical"
    if pct >= warn_pct:
        return "warning"
    return None


def receipt_path(state_dir, metric, level, day):
    return Path(state_dir) / f"{metric}-{level}-{day}.receipt"


def already_sent(state_dir, metric, level, day):
    return receipt_path(state_dir, metric, level, day).exists()


def mark_sent(state_dir, metric, level, day):
    path = receipt_path(state_dir, metric, level, day)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("1", encoding="utf-8")


def send_alert(ops_module, ops_env, key, severity, title, detail, occurred_at, opener=None):
    config = ops_module.company_config(ops_env)
    if config is None:
        print("ops_alert 公司通道未配置，告警仅记录日志", file=sys.stderr)
        return False
    alert = {
        "source": SOURCE,
        "key": key,
        "severity": severity,
        "title": title,
        "detail": detail,
        "occurred_at": occurred_at,
    }
    opener = opener or urllib.request.build_opener()
    try:
        ops_module.send_company(config, alert, opener)
        return True
    except Exception as exc:  # noqa: BLE001 — 告警通道失败不能影响后续告警
        print(f"ops_alert 投递失败：{exc}", file=sys.stderr)
        return False


def top_scripts_block(day_usage, hour_usage, limit=5):
    ordered = sorted(day_usage.items(), key=lambda item: item[1], reverse=True)[:limit]
    lines = []
    for script, count in ordered:
        recent = hour_usage.get(script, 0)
        lines.append(f"  {script}: 今日 {count} 次，最近一小时 {recent} 次")
    return "\n".join(lines) if lines else "  （无数据）"


def top_pairs(day_usage, limit=5):
    return sorted(day_usage.items(), key=lambda item: item[1], reverse=True)[:limit]


def compact_title(metric, pct, used, limit, level, top_pairs, hour_total):
    """分组与定位信息进 title（≤200 字符，detail 白名单只透数值）。

    公司 schema 对 title 脱敏：控制字符/@/URL/类密钥长串会整段替换，
    这里只放短脚本名与数字。完整前 5 名 breakdown 另写 stdout 落 journal。
    """
    top_text = " ".join(f"{name} {count}" for name, count in top_pairs)
    title = (
        f"Cloudflare 用量告警 {metric} {pct:.0f}%（{used}/{limit}，{level}，"
        f"1h+{hour_total}）top {top_text}"
    )
    return title[:200]


def evaluate_metric(state_dir, ops_module, ops_env, metric, used, limit, warn_pct,
                    critical_pct, top_pairs, hour_total, day, occurred_at, opener=None):
    """按阈值评估单个指标，返回 (level, delivered) 或 (None, None)。limit<=0 时跳过。"""
    if limit <= 0:
        return None, None
    pct = used * 100.0 / limit
    level = level_for(pct, warn_pct, critical_pct)
    if level is None:
        return None, None
    if already_sent(state_dir, metric, level, day):
        return None, None
    key = f"cf-usage:{metric}:{level}:{day}"
    title = compact_title(metric, pct, used, limit, level, top_pairs, hour_total)
    # detail 只放 fn::ops_alert_safe_detail 白名单存活的键：计数 int 与受限枚举。
    detail = {"count": int(used), "threshold": int(limit), "environment": "production"}
    if send_alert(ops_module, ops_env, key, level, title, detail, occurred_at, opener):
        mark_sent(state_dir, metric, level, day)
        return level, True
    return level, False


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--env-file", default=DEFAULT_ENV_FILE)
    parser.add_argument("--ops-env-file", default=DEFAULT_OPS_ENV_FILE)
    parser.add_argument("--state-dir", default=DEFAULT_STATE_DIR)
    parser.add_argument("--ops-alert-bin", default=DEFAULT_OPS_ALERT_BIN)
    args = parser.parse_args(argv)

    env = read_env(args.env_file)
    token = env.get("CLOUDFLARE_ANALYTICS_TOKEN", "")
    account_id = env.get("CLOUDFLARE_ACCOUNT_ID", "")
    if not token or not account_id:
        print(
            "cf-usage-alert 未配置（缺 CLOUDFLARE_ANALYTICS_TOKEN/CLOUDFLARE_ACCOUNT_ID），跳过",
            file=sys.stderr,
        )
        return 0

    ops_env = read_env(args.ops_env_file)
    try:
        ops_module = load_ops_alert_module(args.ops_alert_bin)
    except FileNotFoundError:
        print(f"sck-ops-alert 不存在：{args.ops_alert_bin}", file=sys.stderr)
        return 1

    warn_pct = float(env.get("CF_USAGE_WARN_PCT", "60"))
    critical_pct = float(env.get("CF_USAGE_CRITICAL_PCT", "85"))
    workers_limit = int(env.get("CF_USAGE_WORKERS_DAILY_LIMIT", "100000"))
    kv_writes_limit = int(env.get("CF_USAGE_KV_WRITES_DAILY_LIMIT", "1000"))
    kv_dataset = env.get("CF_USAGE_KV_DATASET", "kvOperationsAdaptiveGroups")

    now = datetime.now(timezone.utc)
    day = now.strftime("%Y-%m-%d")
    occurred_at = now.strftime("%Y-%m-%dT%H:%M:%SZ")
    day_start = now.replace(hour=0, minute=0, second=0, microsecond=0)
    hour_start = now - timedelta(hours=1)
    fmt = "%Y-%m-%dT%H:%M:%SZ"

    # 当天用量 + 最近一小时增量
    try:
        day_usage = workers_usage(
            token, account_id, day_start.strftime(fmt), now.strftime(fmt)
        )
        hour_usage = workers_usage(
            token, account_id, hour_start.strftime(fmt), now.strftime(fmt)
        )
    except Exception as exc:  # noqa: BLE001 — 查询失败要自身告警但不刷屏
        key = f"monitor-failed:{day}"
        if not already_sent(args.state_dir, "monitor", "failed", day):
            title = "Cloudflare 用量告警器自身故障：GraphQL 查询失败"
            detail = {"environment": "production", "kind": "processing"}
            print(f"workersInvocationsAdaptive 查询失败：{exc}", file=sys.stderr)
            if send_alert(ops_module, ops_env, key, "critical", title, detail,
                          occurred_at):
                mark_sent(args.state_dir, "monitor", "failed", day)
        print(f"workers 查询失败：{exc}", file=sys.stderr)
        return 1

    total = sum(day_usage.values())
    hour_total = sum(hour_usage.values())
    pairs = top_pairs(day_usage)
    # 完整前 5 名 breakdown 落 journal（detail 白名单不透文本，清单靠主机日志）。
    print(f"cf-usage 快照：全账号今日 {total}，最近一小时 {hour_total}\n" + top_scripts_block(day_usage, hour_usage))

    delivery_failed = False
    _, delivered = evaluate_metric(
        args.state_dir, ops_module, ops_env, "workers", total, workers_limit,
        warn_pct, critical_pct, pairs, hour_total, day, occurred_at,
    )
    if delivered is False:
        delivery_failed = True

    # KV 写次数：查询失败只降级，不阻塞 workers 告警
    try:
        kv = kv_usage(
            token, account_id, day_start.strftime(fmt), now.strftime(fmt), kv_dataset
        )
    except Exception as exc:  # noqa: BLE001
        print(f"kv 查询失败（降级跳过）：{exc}", file=sys.stderr)
    else:
        print(f"cf-usage kv 快照：写 {kv['writes']}、读 {kv['reads']}")
        _, kv_delivered = evaluate_metric(
            args.state_dir, ops_module, ops_env, "kv-writes", kv["writes"],
            kv_writes_limit, warn_pct, critical_pct, [], 0, day, occurred_at,
        )
        if kv_delivered is False:
            delivery_failed = True

    # 投递失败必须非 0 退出：timer 显示失败，故障不静默。
    return 2 if delivery_failed else 0


if __name__ == "__main__":
    sys.exit(main())
