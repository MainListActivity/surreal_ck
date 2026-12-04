#!/usr/bin/env python3
"""systemd OnFailure 告警：读取 server.env 的 OPS_ALERT_WEBHOOK_URL，把失败单元的告警 POST 到运营告警 webhook。

签名与 server/src/ops-alert/ops-alert.ts 相同：X-Ops-Alert-Signature: t=<unix 秒>,v1=<hex HMAC-SHA256("<t>.<body>")>。
未配置 URL 时 no-op（退出码 0）；发送失败退出码 1，只写 journal。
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
        "key": f"host:{host}:systemd-failure:{unit}",
        "severity": "critical",
        "title": f"主机任务失败：{unit}",
        "detail": {"host": host, "unit": unit, **state, "journal": f"journalctl -u {unit} -n 200"},
        "source": "surreal-ck-host",
        "occurred_at": now.isoformat().replace("+00:00", "Z"),
    }


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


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
    args = parser.parse_args(argv)
    if not UNIT.fullmatch(args.unit):
        print("[ops-alert] 单元名无效", file=sys.stderr)
        return 2
    try:
        env = read_env(args.env_file)
    except OSError as error:
        print(f"[ops-alert] 无法读取环境文件：{error.strerror}", file=sys.stderr)
        return 1
    url = env.get("OPS_ALERT_WEBHOOK_URL", "").strip()
    if not url:
        print("[ops-alert] 未配置 OPS_ALERT_WEBHOOK_URL，跳过", file=sys.stderr)
        return 0
    if not re.match(r"https?://", url):
        print("[ops-alert] OPS_ALERT_WEBHOOK_URL 须为 http(s)", file=sys.stderr)
        return 1
    now = now or datetime.datetime.now(datetime.timezone.utc)
    alert = build_alert(args.unit, state_reader(args.unit), hostname(), now)
    try:
        send(url, env.get("OPS_ALERT_WEBHOOK_SECRET", "").strip(), alert, now, opener)
    except (OSError, RuntimeError, urllib.error.URLError) as error:
        reason = f"HTTP {error.code}" if isinstance(error, urllib.error.HTTPError) else type(error).__name__
        print(f"[ops-alert] 告警发送失败：{reason}", file=sys.stderr)
        return 1
    print(f"[ops-alert] 已发送 {alert['key']}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
