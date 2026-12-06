#!/usr/bin/env python3
"""systemd OnFailure 告警：读取 server.env 的运营告警出口配置，把失败单元的告警发往与 server 相同的出口。

默认出口：公司系统 ops_alert（OPS_ALERT_COMPANY_URL + OPS_ALERT_COMPANY_KEY，经 /rpc 以 RECORD access 登录后调用
fn::ops_alert_report）；可选第二出口：OPS_ALERT_WEBHOOK_URL（签名同 server/src/ops-alert/ops-alert.ts）。
均未配置时 no-op（退出码 0）；任一已配置出口失败退出码 1，只写 journal，不输出 URL 与凭证。
交付状态备份使用 --company-only，只使用公司出口，缺少配置时退出码 1。
"""

import argparse
import datetime
import hashlib
import hmac
import json
from pathlib import Path
import re
import socket
import subprocess
import sys
import urllib.error
import urllib.request

SIGNATURE_HEADER = "X-Ops-Alert-Signature"
REPORT_QUERY = "fn::ops_alert_report($source, $key, $severity, $title, $detail, <datetime>$occurred_at)"
IDENT = re.compile(r"\w+")
DEFAULT_ENV_FILE = "/etc/surreal-ck/server.env"
UNIT = re.compile(r"[A-Za-z0-9:_.@\\-]+\.(service|timer)")
UNIT_PROPERTIES = ("Result", "ExecMainStatus", "ExecMainExitTimestamp", "InvocationID")
TIMEOUT_SECONDS = 10


def read_env(path):
    values = {}
    for line in Path(path).read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip().removeprefix("export ").strip()
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
            value = value[1:-1]
        values[key] = value
    return values


def sign(secret, timestamp, body):
    digest = hmac.new(secret.encode(), f"{timestamp}.{body}".encode(), hashlib.sha256).hexdigest()
    return f"t={timestamp},v1={digest}"


def unit_state(unit):
    try:
        output = subprocess.run(
            ["systemctl", "show", *(f"--property={name}" for name in UNIT_PROPERTIES), unit],
            check=True, capture_output=True, text=True, timeout=5, stdin=subprocess.DEVNULL,
        ).stdout
    except (OSError, subprocess.SubprocessError):
        return {}
    state = {}
    for line in output.splitlines():
        key, _, value = line.partition("=")
        if key in UNIT_PROPERTIES and value:
            state[key] = value
    return state


def build_alert(unit, state, host, now):
    return {
        "key": f"host:{host}:systemd-failure:{unit}"[:200],
        "severity": "critical",
        "title": f"主机任务失败：{unit}"[:200],
        "detail": {"host": host, "unit": unit, **state, "journal": f"journalctl -u {unit} -n 200"},
        "source": "surreal-ck-host",
        "occurred_at": now.isoformat().replace("+00:00", "Z"),
    }


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


class RpcError(RuntimeError):
    pass


def rpc(opener, endpoint, headers, method, params):
    body = json.dumps({"id": 1, "method": method, "params": params}, ensure_ascii=False).encode()
    request = urllib.request.Request(endpoint, data=body, method="POST", headers={
        "Content-Type": "application/json", "Accept": "application/json", **headers})
    with opener.open(request, timeout=TIMEOUT_SECONDS) as response:
        if not 200 <= response.status < 300:
            raise RpcError(f"{method} HTTP {response.status}")
        payload = json.loads(response.read())
    if payload.get("error"):
        raise RpcError(f"{method} 被拒绝")
    return payload.get("result")


def signin_token(result):
    if isinstance(result, str) and result:
        return result
    if isinstance(result, dict):
        for name in ("access", "token"):
            if isinstance(result.get(name), str) and result[name]:
                return result[name]
    raise RpcError("signin 未返回令牌")


def send_company(config, alert, opener=None):
    opener = opener or urllib.request.build_opener(NoRedirect)
    endpoint = config["url"].rstrip("/") + "/rpc"
    ns, db = config["ns"], config["db"]
    token = signin_token(rpc(opener, endpoint, {}, "signin", [{"NS": ns, "DB": db, "AC": config["access"], "key": config["key"]}]))
    variables = {name: alert[name] for name in ("source", "key", "severity", "title", "detail", "occurred_at")}
    results = rpc(opener, endpoint, {"Authorization": f"Bearer {token}", "surreal-ns": ns, "surreal-db": db},
                  "query", [REPORT_QUERY, variables])
    if (not isinstance(results, list) or len(results) != 1
            or not isinstance(results[0], dict) or results[0].get("status") != "OK"):
        raise RpcError("ops_alert 写入失败")


def company_config(env):
    url, key = env.get("OPS_ALERT_COMPANY_URL", "").strip(), env.get("OPS_ALERT_COMPANY_KEY", "").strip()
    if not url and not key:
        return None
    config = {
        "url": url, "key": key,
        "ns": env.get("OPS_ALERT_COMPANY_NS", "").strip() or "company",
        "db": env.get("OPS_ALERT_COMPANY_DB", "").strip() or "main",
        "access": env.get("OPS_ALERT_COMPANY_ACCESS", "").strip() or "ops_alert_writer",
    }
    if not url or not key:
        raise ValueError("OPS_ALERT_COMPANY_URL 与 OPS_ALERT_COMPANY_KEY 必须一起配置")
    if not re.match(r"https?://", url):
        raise ValueError("OPS_ALERT_COMPANY_URL 须为 http(s)")
    if not all(IDENT.fullmatch(config[name]) for name in ("ns", "db", "access")):
        raise ValueError("OPS_ALERT_COMPANY_NS/DB/ACCESS 只能是字母数字下划线")
    return config


def send(url, secret, alert, now, opener=None):
    body = json.dumps(alert, ensure_ascii=False, separators=(",", ":"))
    headers = {"Content-Type": "application/json"}
    if secret:
        headers[SIGNATURE_HEADER] = sign(secret, int(now.timestamp()), body)
    request = urllib.request.Request(url, data=body.encode(), headers=headers, method="POST")
    opener = opener or urllib.request.build_opener(NoRedirect)
    with opener.open(request, timeout=TIMEOUT_SECONDS) as response:
        if not 200 <= response.status < 300:
            raise RuntimeError(f"HTTP {response.status}")


def main(argv=None, now=None, opener=None, state_reader=unit_state, hostname=socket.gethostname):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--env-file", default=DEFAULT_ENV_FILE)
    parser.add_argument("--unit", required=True)
    parser.add_argument("--company-only", action="store_true", help="仅发送到公司系统，要求公司出口已配置")
    args = parser.parse_args(argv)
    if not UNIT.fullmatch(args.unit):
        print("[ops-alert] 单元名无效", file=sys.stderr)
        return 2
    try:
        env = read_env(args.env_file)
    except OSError as error:
        print(f"[ops-alert] 无法读取环境文件：{error.strerror}", file=sys.stderr)
        return 1
    try:
        company = company_config(env)
    except ValueError as error:
        print(f"[ops-alert] {error}", file=sys.stderr)
        return 1
    if args.company_only and not company:
        print("[ops-alert] 未配置公司系统告警出口（OPS_ALERT_COMPANY_URL / OPS_ALERT_COMPANY_KEY）", file=sys.stderr)
        return 1
    url = "" if args.company_only else env.get("OPS_ALERT_WEBHOOK_URL", "").strip()
    if url and not re.match(r"https?://", url):
        print("[ops-alert] OPS_ALERT_WEBHOOK_URL 须为 http(s)", file=sys.stderr)
        return 1
    if not company and not url:
        print("[ops-alert] 未配置运营告警出口（OPS_ALERT_COMPANY_URL / OPS_ALERT_WEBHOOK_URL），跳过", file=sys.stderr)
        return 0
    now = now or datetime.datetime.now(datetime.timezone.utc)
    alert = build_alert(args.unit, state_reader(args.unit), hostname(), now)
    exits = []
    if company:
        exits.append(("company", lambda: send_company(company, alert, opener)))
    if url:
        exits.append(("webhook", lambda: send(url, env.get("OPS_ALERT_WEBHOOK_SECRET", "").strip(), alert, now, opener)))
    failed = False
    for name, deliver in exits:
        try:
            deliver()
        except (OSError, RuntimeError, ValueError, urllib.error.URLError) as error:
            reason = f"HTTP {error.code}" if isinstance(error, urllib.error.HTTPError) else (
                str(error) if isinstance(error, RpcError) else type(error).__name__)
            print(f"[ops-alert] 告警发送失败（{name}）：{reason}", file=sys.stderr)
            failed = True
        else:
            print(f"[ops-alert] 已发送（{name}）{alert['key']}", file=sys.stderr)
    return 1 if failed else 0

if __name__ == "__main__":
    sys.exit(main())
