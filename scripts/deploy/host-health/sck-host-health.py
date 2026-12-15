#!/usr/bin/env python3
"""主机静默故障巡检：磁盘/inode、单元状态与重启风暴、TLS 证书余期、origin 5xx 比例。

每 5 分钟由 systemd timer 触发，只读操作（df/systemctl/journalctl/openssl s_client），
不写业务数据。告警经 sck-ops-alert 公司通道写 ops_alert；同一告警 1 小时内去重，
条件恢复时发一条 recovery 通知（info）。状态存于 state 目录 JSON。

阈值（env 可覆盖）：
  磁盘/inode：warn 85% / critical 92%（DISK_WARN_PCT / DISK_CRIT_PCT）
  单元 failed/inactive 即 critical；15 分钟重启 > 2 次 critical（RESTART_MAX）
  TLS 余期 < 14 天 critical（TLS_WARN_DAYS）
  origin 5xx 比例 > 5%（HTTP_5XX_PCT）连续 2 个周期才告警

detail 只放公司 ops_alert_safe_detail 白名单存活的键（count/threshold/environment），
定位信息全部进 title（≤200 字符）。
"""

from __future__ import annotations

import argparse
import importlib.machinery
import importlib.util
import json
import re
import socket
import subprocess
import sys
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

DEFAULT_OPS_ENV_FILE = "/etc/surreal-ck-host-health/ops-alert.env"
DEFAULT_STATE_DIR = "/var/lib/surreal-ck-host-health"
DEFAULT_OPS_ALERT_BIN = "/usr/local/sbin/sck-ops-alert"

SOURCE = "surreal-ck-host"
TIMEOUT_SECONDS = 10
DEDUP_SECONDS = 3600

DEFAULT_UNITS = ["tikv.service", "pd.service", "surrealdb.service", "caddy.service", "surreal-ck-hono.service"]
DEFAULT_TLS_HOSTS = ["l", "www", "o", "data", "status", "upload"]
DEFAULT_DOMAIN = "maplayer.top"
ORIGIN_UNIT_DEFAULT = "surreal-ck-hono.service"

DISK_WARN_PCT = 85.0
DISK_CRIT_PCT = 92.0
TLS_WARN_DAYS = 14
HTTP_5XX_PCT = 5.0
RESTART_WINDOW_MIN = 15
RESTART_MAX = 2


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
        values[key.strip().removeprefix("export ").strip()] = value.strip().strip('"').strip("'")
    return values


def load_ops_alert_module(path):
    loader = importlib.machinery.SourceFileLoader("sck_ops_alert", path)
    module = importlib.util.module_from_spec(importlib.machinery.ModuleSpec("sck_ops_alert", loader))
    loader.exec_module(module)
    return module


class State:
    """同一 key 1 小时去重 + active 标记驱动恢复通知。entry: {active, sent, consecutive}。"""

    def __init__(self, path):
        self.path = Path(path)
        try:
            self.data = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            self.data = {}

    def save(self):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps(self.data), encoding="utf-8")
        tmp.replace(self.path)

    def entry(self, key):
        return self.data.get(key, {})

    def should_alert(self, key, now_ts):
        return now_ts - self.entry(key).get("sent", 0) >= DEDUP_SECONDS

    def mark_alerted(self, key, now_ts, active=True):
        self.data[key] = {**self.entry(key), "active": active, "sent": now_ts}

    def is_active(self, key):
        return bool(self.entry(key).get("active"))

    def mark_recovered(self, key):
        self.data[key] = {**self.entry(key), "active": False}

    def consecutive(self, key):
        return int(self.entry(key).get("consecutive", 0))

    def set_consecutive(self, key, n):
        self.data[key] = {**self.entry(key), "consecutive": n}

    def active_alert_keys(self, base):
        return [k for k in self.data
                if k.startswith(f"{base}:") and not k.endswith(":recovered") and self.is_active(k)]


def send_alert(ops_module, ops_env, key, severity, title, detail, occurred_at, opener=None):
    config = ops_module.company_config(ops_env)
    if config is None:
        print("ops_alert 公司通道未配置，告警仅记录日志", file=sys.stderr)
        return False
    alert = {
        "source": SOURCE, "key": key, "severity": severity,
        "title": title[:200], "detail": detail, "occurred_at": occurred_at,
    }
    opener = opener or urllib.request.build_opener()
    try:
        ops_module.send_company(config, alert, opener)
        return True
    except Exception as exc:  # noqa: BLE001 — 单条失败不阻塞其余检查
        print(f"ops_alert 投递失败：{exc}", file=sys.stderr)
        return False


def evaluate(state, ops_module, ops_env, base, severity, breached, title, detail,
             occurred_at, now_ts, opener=None):
    """统一生命周期：违约告警 key=base:severity（1h 去重，升级不受去重阻塞）；
    恢复时若任一级别曾告警则发一条 base:recovered（info），并清 active 标记。"""
    if breached:
        key = f"{base}:{severity}"
        if state.should_alert(key, now_ts) and send_alert(
                ops_module, ops_env, key, severity, title, detail, occurred_at, opener):
            state.mark_alerted(key, now_ts)
        return
    prior = state.active_alert_keys(base)
    if not prior:
        return
    recovery_key = f"{base}:recovered"
    if state.should_alert(recovery_key, now_ts) and send_alert(
            ops_module, ops_env, recovery_key, "info", f"已恢复：{title[:170]}",
            detail, occurred_at, opener):
        state.mark_alerted(recovery_key, now_ts, active=False)
    for key in prior:
        state.mark_recovered(key)


# ---------- 检查项：纯函数 + 注入输入，便于伪造测试 ----------

def check_disk(df_text, emit, warn_pct=DISK_WARN_PCT, crit_pct=DISK_CRIT_PCT):
    """df -P / 与 df -iP / 两段输出（空行分隔）。emit(base, severity, breached, title, detail)。"""
    blocks = df_text.strip().split("\n\n")
    for idx, label, word in ((0, "disk", "空间"), (1, "inode", "inode")):
        if idx >= len(blocks):
            continue
        lines = blocks[idx].splitlines()
        if len(lines) < 2:
            continue
        pct = None
        for field in lines[1].split():
            if field.endswith("%") and field[:-1].isdigit():
                pct = float(field[:-1])
                break
        if pct is None:
            continue
        severity = "critical" if pct >= crit_pct else "warning" if pct >= warn_pct else None
        emit(f"host-health:{label}-root", severity or "warning", severity is not None,
             f"主机根分区{word}用量 {pct:.0f}%（阈值 {warn_pct:.0f}/{crit_pct:.0f}）",
             {"count": int(pct), "threshold": int(crit_pct if severity == "critical" else warn_pct),
              "environment": "production"})


def check_units(unit_reports, emit, restart_max=RESTART_MAX):
    """unit_reports: {unit: {"active": str, "restarts": int}}。"""
    for unit, report in sorted(unit_reports.items()):
        slug = unit.replace(".", "-").replace("@", "-")
        active = report.get("active", "unknown")
        emit(f"host-health:unit-{slug}", "critical", active != "active",
             f"主机单元 {unit} 状态 {active}",
             {"count": 0 if active != "active" else 1, "threshold": 1, "environment": "production"})
        restarts = int(report.get("restarts", 0))
        emit(f"host-health:restart-{slug}", "critical", restarts > restart_max,
             f"主机单元 {unit} 15 分钟重启 {restarts} 次（阈值 {restart_max}）",
             {"count": restarts, "threshold": restart_max, "environment": "production"})


def check_tls(cert_days, emit, warn_days=TLS_WARN_DAYS):
    """cert_days: {host: 剩余天数 float 或 None}。None=取不到（网络抖动），不告警也不恢复。"""
    for host, days in sorted(cert_days.items()):
        if days is None:
            continue
        emit(f"host-health:tls-{host.replace('.', '-')}", "critical", days < warn_days,
             f"TLS 证书 {host} 剩余 {days:.1f} 天（阈值 {warn_days}）",
             {"count": int(days), "threshold": warn_days, "environment": "production"})


def parse_http_journal(journal_text):
    """解析 journal 中的 [http] 行，返回 (5xx 数, 总请求数)。

    错误行（>=400）逐条：[http] {"method":..,"status":500,..}
    聚合行（<400）：[http] {"windowSec":60,"total":N,"routes":{"GET /x 200":{"count":N}}}"""
    errors5xx = errors4xx = success = 0
    for line in journal_text.splitlines():
        marker = line.find("[http] ")
        if marker < 0:
            continue
        try:
            payload = json.loads(line[marker + len("[http] "):])
        except ValueError:
            continue
        if "status" in payload:
            status = int(payload["status"])
            if status >= 500:
                errors5xx += 1
            elif status >= 400:
                errors4xx += 1
        elif "routes" in payload:
            for route_key, bucket in payload["routes"].items():
                try:
                    status = int(str(route_key).rsplit(" ", 1)[-1])
                except ValueError:
                    status = 200
                count = int(bucket.get("count", 0))
                if status >= 500:
                    errors5xx += count
                elif status >= 400:
                    errors4xx += count
                else:
                    success += count
    return errors5xx, errors5xx + errors4xx + success


def check_http5xx(journal_text, state, emit, pct_threshold=HTTP_5XX_PCT, window_min=10):
    """5xx 比例连续两个周期超阈值才告警（state 记 consecutive）；恢复即刻通知。"""
    key_base = "host-health:origin-5xx"
    errors, total = parse_http_journal(journal_text)
    pct = (errors * 100.0 / total) if total else 0.0
    if total > 0 and pct > pct_threshold:
        consecutive = state.consecutive(key_base) + 1
    else:
        consecutive = 0
    state.set_consecutive(key_base, consecutive)
    emit(key_base, "critical", consecutive >= 2,
         f"origin 5xx 比例 {pct:.1f}%（{errors}/{total}，最近 {window_min} 分钟，阈值 {pct_threshold:.0f}%，连续 {consecutive} 周期）",
         {"count": errors, "threshold": total, "environment": "production"})


# ---------- 只读采集层 ----------

def run_readonly(cmd, timeout=TIMEOUT_SECONDS):
    try:
        result = subprocess.run(cmd, capture_output=True, text=True,
                                timeout=timeout, stdin=subprocess.DEVNULL)
        return result.stdout
    except (OSError, subprocess.SubprocessError):
        return ""


def collect_disk():
    return run_readonly(["df", "-P", "/"]).strip() + "\n\n" + run_readonly(["df", "-iP", "/"]).strip()


def collect_units(units, window_min=RESTART_WINDOW_MIN):
    reports = {}
    for unit in units:
        active = run_readonly(["systemctl", "is-active", unit]).strip() or "unknown"
        journal = run_readonly(["journalctl", "-u", unit, "--since", f"-{window_min}min",
                                "--no-pager", "-o", "cat"])
        restarts = sum(1 for line in journal.splitlines() if line.startswith("Started "))
        reports[unit] = {"active": active, "restarts": restarts}
    return reports


def parse_cert_days(not_after_text, now=None):
    """openssl 输出 notAfter=Dec 31 23:59:59 2026 GMT → 剩余天数。"""
    now = now or datetime.now(timezone.utc)
    text = not_after_text.strip()
    for fmt in ("%b %d %H:%M:%S %Y %Z", "%b  %d %H:%M:%S %Y %Z"):
        try:
            expiry = datetime.strptime(text, fmt).replace(tzinfo=timezone.utc)
            return (expiry - now).total_seconds() / 86400.0
        except ValueError:
            continue
    return None


def collect_tls(hosts, domain, connector=None):
    days = {}
    for sub in hosts:
        host = f"{sub}.{domain}"
        if connector is not None:
            days[host] = connector(host)
            continue
        try:
            result = subprocess.run(
                ["openssl", "s_client", "-connect", f"{host}:443", "-servername", host],
                input="", capture_output=True, text=True, timeout=TIMEOUT_SECONDS)
        except (OSError, subprocess.SubprocessError):
            days[host] = None
            continue
        match = re.search(r"notAfter=(.+)", result.stdout + result.stderr)
        days[host] = parse_cert_days(match.group(1)) if match else None
    return days


def collect_http_journal(origin_unit, window_min=10):
    return run_readonly(["journalctl", "-u", origin_unit, "--since", f"-{window_min}min",
                         "--no-pager", "-o", "cat"])


# ---------- 主流程 ----------

def main(argv=None, *, collectors=None, now=None, opener=None, state_dir=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ops-env-file", default=DEFAULT_OPS_ENV_FILE)
    parser.add_argument("--state-dir", default=DEFAULT_STATE_DIR)
    parser.add_argument("--ops-alert-bin", default=DEFAULT_OPS_ALERT_BIN)
    args = parser.parse_args(argv)

    ops_module = load_ops_alert_module(args.ops_alert_bin)
    ops_env = dict(read_env(args.ops_env_file))
    if state_dir is not None:
        args.state_dir = state_dir
    units = [u.strip() for u in ops_env.get("HOST_HEALTH_UNITS", ",".join(DEFAULT_UNITS)).split(",") if u.strip()]
    tls_hosts = [h.strip() for h in ops_env.get("HOST_HEALTH_TLS_HOSTS", ",".join(DEFAULT_TLS_HOSTS)).split(",") if h.strip()]
    domain = ops_env.get("HOST_HEALTH_DOMAIN", DEFAULT_DOMAIN)
    origin_unit = ops_env.get("HOST_HEALTH_ORIGIN_UNIT", ORIGIN_UNIT_DEFAULT)
    disk_warn = float(ops_env.get("DISK_WARN_PCT", DISK_WARN_PCT))
    disk_crit = float(ops_env.get("DISK_CRIT_PCT", DISK_CRIT_PCT))
    tls_days = int(ops_env.get("TLS_WARN_DAYS", TLS_WARN_DAYS))
    http_pct = float(ops_env.get("HTTP_5XX_PCT", HTTP_5XX_PCT))
    restart_max = int(ops_env.get("RESTART_MAX", RESTART_MAX))

    now = now or datetime.now(timezone.utc)
    occurred_at = now.isoformat().replace("+00:00", "Z")
    now_ts = now.timestamp()
    state = State(Path(args.state_dir) / "host-health-state.json")

    collectors = collectors or {}
    disk_text = collectors.get("disk", collect_disk)()
    unit_reports = collectors.get("units", lambda: collect_units(units))()
    cert_days = collectors.get("tls", lambda: collect_tls(tls_hosts, domain))()
    http_journal = collectors.get("http", lambda: collect_http_journal(origin_unit))()

    def emit(base, severity, breached, title, detail):
        evaluate(state, ops_module, ops_env, base, severity, breached, title, detail,
                 occurred_at, now_ts, opener)

    check_disk(disk_text, emit, disk_warn, disk_crit)
    check_units(unit_reports, emit, restart_max)
    check_tls(cert_days, emit, tls_days)
    check_http5xx(http_journal, state, emit, http_pct)
    state.save()
    print(f"[host-health] 巡检完成 host={socket.gethostname()}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
