#!/usr/bin/env python3
"""主机静默故障巡检：磁盘/inode、单元状态与重启风暴、TLS 证书余期、origin 5xx 比例。

每 5 分钟由 systemd timer 触发，只读操作（df/systemctl/journalctl/python ssl），
不写业务数据。告警经 sck-ops-alert 公司通道写 ops_alert；同一告警 1 小时内去重，
条件恢复时发一条 recovery 通知（info）。状态存于 state 目录 JSON。
采集故障语义：读不到一律当作无数据（不告警不恢复），绝不当作违约；
唯一例外是 TLS 采集连续两周期全军覆没——那是检查本身失效，单独告警。

阈值（env 可覆盖）：
  磁盘/inode：warn 85% / critical 92%（DISK_WARN_PCT / DISK_CRIT_PCT）
  单元 failed/inactive 即 critical；非正常退出逐事件 warning，15 分钟非正常退出 > 2 次 critical（RESTART_MAX）
  接流数据库意外重启：一次变更即 warning（独立逐事件状态，不走 1 小时限流）
  TLS 余期 < 14 天 critical（TLS_WARN_DAYS）
  origin 5xx 比例 > 5%（HTTP_5XX_PCT）连续 2 个周期才告警

detail 只放公司 ops_alert_safe_detail 白名单存活的键，
定位信息全部进 title（≤200 字符）。
"""

from __future__ import annotations

import argparse
import importlib.machinery
import importlib.util
import json
import os
import re
import socket
import subprocess
import sys
import time
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

DEFAULT_OPS_ENV_FILE = "/etc/surreal-ck-host-health/ops-alert.env"
DEFAULT_STATE_DIR = "/var/lib/surreal-ck-host-health"
DEFAULT_OPS_ALERT_BIN = "/usr/local/sbin/sck-ops-alert"

SOURCE = "surreal-ck-host"
TIMEOUT_SECONDS = 10
DEDUP_SECONDS = 3600

DEFAULT_UNITS = ["sck-tikv-pd.service", "sck-tikv-store.service", "surrealdb.service", "caddy.service", "surreal-ck-hono.service"]
# delivery-upload 在覆盖清单内：若 DNS/握手失败会按失败告警显性暴露（连续 2 周期），而非静默排除
DEFAULT_TLS_HOSTS = ["l", "www", "o", "data", "status", "delivery-upload"]
DEFAULT_DOMAIN = "maplayer.top"
ORIGIN_UNIT_DEFAULT = "surreal-ck-hono.service"

DISK_WARN_PCT = 85.0
DISK_CRIT_PCT = 92.0
TLS_WARN_DAYS = 14
HTTP_5XX_PCT = 5.0
RESTART_WINDOW_MIN = 15
RESTART_MAX = 2

DB_UNITS = frozenset(("surrealdb.service", "surrealdb-bg@blue.service", "surrealdb-bg@green.service"))
DB_RESTART_STATE = "db-restart-observation"
# systemd v249's UNIT_PROCESS_EXIT and the private, root-written BG plan marker.
DB_EXIT_MESSAGE_ID = "98e322203f7a4ed290d09fe03c09fe15"
DB_PLAN_MESSAGE_ID = "f3c94c1d49cf46d9b979c4265e964e56"
DB_PLAN_PENDING_US = 180_000_000
# Stable manager MESSAGE_IDs from systemd v249 sd-messages.h.
UNIT_STARTED_ID = "39f53479d3a045ac8e11786248231fbf"
UNIT_STOPPING_ID = "de5b426a63be47a7b6ac3eaac82e2f6f"
UNIT_STOPPED_ID = "9d1aaa27d60140bd96365438aad20286"
UNIT_SUCCESS_ID = "7ad2d189f7e94e70a38c781354912448"
UNIT_FAILURE_ID = "d9b373ed55a64feb8242e02dbe79a49c"
UNIT_RESTART_ID = "5eb03494b6584870a536b337290809b3"
UNIT_OOM_ID = "fe6faa94e7774663a0da52717891d8ef"
UNIT_JOURNAL_IDS = (UNIT_STARTED_ID, UNIT_STOPPING_ID, UNIT_STOPPED_ID,
                    UNIT_SUCCESS_ID, UNIT_FAILURE_ID, UNIT_RESTART_ID,
                    UNIT_OOM_ID, DB_EXIT_MESSAGE_ID)
UNIT_EVENT_STATE = "unit-exit-observations"
JOURNAL_LIMIT = 256
DB_JOURNAL_FIELDS = (
    "UNIT,MESSAGE_ID,MESSAGE,_UID,_PID,EXIT_CODE,EXIT_STATUS,UNIT_RESULT,JOB_RESULT,"
    "SCK_DB_PLAN_ID,SCK_DB_PLAN_PHASE,SCK_DB_PLAN_START,SCK_DB_PLAN_RESTARTS"
)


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
    """unit_reports: {unit: {"active": str 或 None, "restarts": int}}。
    active=None 表示读不到状态（D-Bus 故障/空输出），当作无数据：不告警也不恢复，
    与 TLS 的 None 同语义——采集故障绝不能当违约。"""
    for unit, report in sorted(unit_reports.items()):
        slug = unit.replace(".", "-").replace("@", "-")
        active = report.get("active")
        if active is not None:
            emit(f"host-health:unit-{slug}", "critical", active != "active",
                 f"主机单元 {unit} 状态 {active}",
                 {"count": 0 if active != "active" else 1, "threshold": 1, "environment": "production"})
        restarts = int(report.get("restarts", 0))
        unknown = report.get("restart_unknown", False)
        emit(f"host-health:restart-unknown-{slug}", "warning", unknown,
             f"主机单元 {unit} 重启原因未知（journal 缺失、不完整或无法确认前次正常停止）",
             {"environment": "production"})
        if not unknown or restarts > restart_max:
            emit(f"host-health:restart-{slug}", "critical", restarts > restart_max,
                 f"主机单元 {unit} 15 分钟异常退出 {restarts} 次（阈值 {restart_max}）",
                 {"count": restarts, "threshold": restart_max, "environment": "production"})


def check_unit_exit_events(state, reports, db_unit, send, observed_at, now_ts):
    """Per-event notification; recent observation windows overlap. Never use a planned
    start as a substitute for exit proof. Return DB events staged for independent
    baseline-monitor deduplication; that monitor still catches missing journal evidence."""
    track = state.entry(UNIT_EVENT_STATE)
    seen = track.setdefault("seen", {})
    pending = track.setdefault("pending", {})
    baselines = track.setdefault("baselines", {})
    state.data[UNIT_EVENT_STATE] = track
    db_covered = set()
    for unit, report in sorted(reports.items()):
        slug = unit.replace(".", "-").replace("@", "-")
        snapshot, previous = report.get("snapshot"), baselines.get(unit)
        if snapshot is not None:
            # A blank journal may mean no events, or lost records. If a sampled
            # process actually changed, do not call the transition healthy without proof.
            if previous is not None:
                same_boot = snapshot["boot"] == previous["boot"]
                delta = snapshot["restarts"] - previous["restarts"] if same_boot else 0
                changed = not same_boot or snapshot["start"] != previous["start"]
                matches = [t for t in report.get("transitions", ())
                           if t["boot"] == snapshot["boot"] and t["mono"] >= snapshot["start"]]
                bad = [e for e in report.get("events", ())
                       if e["boot"] == previous["boot"] and e["mono"] >= previous["start"]]
                if ((changed and (not same_boot or not matches or matches[-1]["outcome"] == "unknown"))
                        or (delta > 0 and len(bad) < delta)):
                    report["restart_unknown"] = True
            baselines[unit] = snapshot
        for event in report.get("events", ()):
            if unit == db_unit:
                db_covered.add((event["boot"], event["mono"]))
            key = f"host-health:unit-exit:{slug}:{event['boot']}:{event['mono']}"
            if key in seen or key in pending:
                continue
            at = event.get("at")
            time_text = f"事件时间 {at}" if at else f"退出时间未知；检测时间 {observed_at}"
            pending[key] = {"title": f"主机单元 {unit} 异常退出（{time_text}；{event['reason']}）",
                            "detail": event["detail"], "occurred_at": at or observed_at}
    # Keep deliveries retryable even after the journal window closes.
    for key, ts in list(seen.items()):
        if 0 <= now_ts - ts > 86400:
            del seen[key]
    state.save()
    for key, alert in list(pending.items()):
        if send(key, "warning", alert["title"], alert["detail"], alert["occurred_at"]):
            seen[key] = now_ts
            del pending[key]
            state.save()
    return db_covered


def check_tls(cert_days, state, emit, warn_days=TLS_WARN_DAYS):
    """cert_days: {host: {"days": float|None, "error": str|None}}（兼容旧输入 float/None）。

    语义三分：
    - days 有效：余期 < 阈值即 critical（含负值=已过期）。
    - error 非空（dns/timeout/handshake/no-cert）：对生产域这是『站点不可达』级事实，
      但单次可能是监测侧网络抖动——连续 2 个周期才 warning（与 5xx 同节律）；恢复即刻通知。
    - 旧式 None（采集层未分层）：不告警也不恢复，维持原『采集故障不当违约』。
    配置 >=3 个主机且全部取不到、连续两个周期：采集本身失效，critical（防静默）。"""
    fetched = 0
    for host, raw in sorted(cert_days.items()):
        if isinstance(raw, dict):
            days, error = raw.get("days"), raw.get("error")
        else:
            days, error = raw, None
        slug = host.replace('.', '-')
        key_base = f"host-health:tls-fail-{slug}"
        if error:
            consecutive = state.consecutive(key_base) + 1
        else:
            consecutive = 0
        state.set_consecutive(key_base, consecutive)
        # 无 error 也要 emit(breached=False)——evaluate 借此发恢复通知并清 active
        emit(key_base, "warning", bool(error) and consecutive >= 2,
             f"TLS 探测 {host} 失败（{error}，连续 {consecutive} 周期）——域名解析/握手层面不可达",
             {"count": consecutive, "threshold": 2, "environment": "production"})
        if error:
            continue
        if days is None:
            continue
        fetched += 1
        emit(f"host-health:tls-{slug}", "critical", days < warn_days,
             f"TLS 证书 {host} 剩余 {days:.1f} 天（阈值 {warn_days}）",
             {"count": int(days), "threshold": warn_days, "environment": "production"})
    key_base = "host-health:tls-collect"
    if len(cert_days) >= 3 and fetched == 0:
        consecutive = state.consecutive(key_base) + 1
    else:
        consecutive = 0
    state.set_consecutive(key_base, consecutive)
    emit(key_base, "critical", consecutive >= 2,
         f"TLS 证书采集连续 {consecutive} 周期全部失败（{len(cert_days)} 个主机无一取到，检查疑似失效）",
         {"count": fetched, "threshold": len(cert_days), "environment": "production"})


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


def probe_unit_active(unit, run=subprocess.run):
    """systemctl is-active。stdout 为空（D-Bus 断连、非零退出无输出等）返回 None=无数据；
    非零退出但 stdout 有内容（如 inactive，rc=3）仍是真实数据。run 可注入以测试。"""
    try:
        result = run(["systemctl", "is-active", unit], capture_output=True, text=True,
                     timeout=TIMEOUT_SECONDS, stdin=subprocess.DEVNULL)
    except (OSError, subprocess.SubprocessError):
        return None
    out = (result.stdout or "").strip()
    return out or None


def manager_journal(unit, *, boot=None, window_min=None, run=subprocess.run, plans=False):
    command = ["journalctl", "--no-pager", "--quiet", "-o", "json", "-n", str(JOURNAL_LIMIT),
               f"--output-fields={DB_JOURNAL_FIELDS}", f"UNIT={unit}"]
    if boot is not None:
        command.append(f"_BOOT_ID={boot}")
    if window_min is not None:
        command += ["--since", f"-{window_min}min"]
    ids = (*UNIT_JOURNAL_IDS, DB_PLAN_MESSAGE_ID) if plans else UNIT_JOURNAL_IDS
    command += [f"MESSAGE_ID={mid}" for mid in ids]
    try:
        result = run(command, capture_output=True, text=True, timeout=TIMEOUT_SECONDS,
                     stdin=subprocess.DEVNULL)
    except (OSError, subprocess.SubprocessError):
        return None
    if result.returncode != 0 or (getattr(result, "stderr", "") or "").strip():
        return None
    return result.stdout or ""


def collect_units(units, window_min=RESTART_WINDOW_MIN, run=subprocess.run):
    reports = {}
    for unit in units:
        active, snapshot = collect_unit_snapshot(unit, run=run)
        journal = manager_journal(unit, window_min=window_min, run=run)
        reports[unit] = {"active": active, "snapshot": snapshot, **restart_observations(journal, unit)}
        if snapshot is None:
            reports[unit]["restart_unknown"] = True
    return reports



def db_unit_from_manifest(units):
    """The manifest follows traffic. Never guess a color or check a standby."""
    candidates = DB_UNITS.intersection(units)
    return next(iter(candidates)) if len(candidates) == 1 else None


def db_uint(value):
    return int(value) if isinstance(value, str) and re.fullmatch(r"[0-9]{1,19}", value) else None


def db_start_time(value):
    match = re.fullmatch(r"\w{3} (\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}) UTC", value or "")
    if not match:
        return None
    try:
        return datetime.strptime(match[1], "%Y-%m-%d %H:%M:%S").replace(
            tzinfo=timezone.utc).isoformat().replace("+00:00", "Z")
    except ValueError:
        return None


def collect_unit_snapshot(unit, run=subprocess.run, boot_path="/proc/sys/kernel/random/boot_id"):
    """Read active state and restart identity in one bounded systemctl operation."""
    try:
        boot = Path(boot_path).read_text(encoding="ascii").strip().replace("-", "")
    except (OSError, ValueError):
        boot = ""
    try:
        result = run([
            "systemctl", "show", "--no-pager", "--property=LoadState", "--property=ActiveState",
            "--property=NRestarts", "--property=ExecMainStartTimestampMonotonic",
            "--property=ExecMainStartTimestamp", unit,
        ], capture_output=True, text=True, timeout=TIMEOUT_SECONDS, stdin=subprocess.DEVNULL,
            env={**os.environ, "LC_ALL": "C", "TZ": "UTC"})
    except (OSError, ValueError, subprocess.SubprocessError):
        return None, None
    if result.returncode != 0:
        return None, None
    fields = dict(line.split("=", 1) for line in (result.stdout or "").splitlines() if "=" in line)
    active = fields.get("ActiveState")
    restarts = db_uint(fields.get("NRestarts"))
    start = db_uint(fields.get("ExecMainStartTimestampMonotonic"))
    if (fields.get("LoadState") != "loaded" or active != "active"
            or not re.fullmatch(r"[0-9a-f]{32}", boot) or restarts is None or not start):
        return active or None, None
    return active, {"unit": unit, "boot": boot, "start": start, "restarts": restarts,
                    "started_at": db_start_time(fields.get("ExecMainStartTimestamp"))}


def collect_db_restart_snapshot(unit, run=subprocess.run, boot_path="/proc/sys/kernel/random/boot_id"):
    """Compatibility for injected database collectors and the traffic-handoff monitor."""
    return collect_unit_snapshot(unit, run, boot_path)[1]


def collect_db_restart_journal(unit, boot):
    return manager_journal(unit, boot=boot, plans=True)


def manager_entries(text, unit, boot=None):
    """Use trusted manager metadata, never application log text as intent or exit proof."""
    result = []
    complete = text is not None
    for line in (text or "").splitlines():
        try:
            row = json.loads(line)
        except ValueError:
            complete = False
            continue
        if not isinstance(row, dict) or row.get("UNIT") != unit:
            complete = False
            continue
        row_boot = row.get("_BOOT_ID")
        if not isinstance(row_boot, str) or not re.fullmatch(r"[0-9a-f]{32}", row_boot):
            complete = False
            continue
        if boot is not None and row_boot != boot:
            continue
        ts = db_uint(row.get("__MONOTONIC_TIMESTAMP"))
        if ts is None:
            complete = False
            continue
        mid = row.get("MESSAGE_ID")
        if mid == DB_PLAN_MESSAGE_ID:
            if row.get("_UID") == "0":
                result.append((ts, row))
        elif mid in UNIT_JOURNAL_IDS and row.get("_PID") == "1" and row.get("_UID") == "0":
            result.append((ts, row))
    if len((text or "").splitlines()) >= JOURNAL_LIMIT:
        complete = False
    return sorted(result, key=lambda item: (item[1]["_BOOT_ID"], item[0])), complete


def db_restart_journal_entries(text, unit, boot):
    return manager_entries(text, unit, boot)[0]


def journal_time(row):
    wall_us = db_uint(row.get("__REALTIME_TIMESTAMP"))
    try:
        return (datetime.fromtimestamp(wall_us / 1_000_000, timezone.utc).isoformat()
                .replace("+00:00", "Z")) if wall_us is not None else None
    except (OverflowError, OSError, ValueError):
        return None


def classify_exit_episode(entries):
    """A successful stop is affirmative evidence; a plan or Started alone never is.
    Any abnormal result wins over a successful administrative stop later in the episode.
    """
    stopped = [mono for mono, row in entries
               if row.get("MESSAGE_ID") == UNIT_STOPPED_ID and row.get("JOB_RESULT") == "done"]
    successes = [mono for mono, row in entries if row.get("MESSAGE_ID") == UNIT_SUCCESS_ID]
    clean = any(ok <= stop for ok in successes for stop in stopped)
    attempts = [mono for mono, row in entries if row.get("MESSAGE_ID") == UNIT_STOPPING_ID]
    scheduled = any(row.get("MESSAGE_ID") == UNIT_RESTART_ID for _, row in entries)
    boundaries = [mono for mono, row in entries
                  if row.get("MESSAGE_ID") in (UNIT_STARTED_ID, UNIT_RESTART_ID, UNIT_STOPPED_ID)]
    bad, oom, failures = [], [], []
    for mono, row in entries:
        mid = row.get("MESSAGE_ID")
        if mid == UNIT_OOM_ID or (mid == UNIT_FAILURE_ID and row.get("UNIT_RESULT") == "oom-kill"):
            oom.append((mono, row))
        elif mid == UNIT_FAILURE_ID:
            failures.append((mono, row))
        elif mid == DB_EXIT_MESSAGE_ID:
            message = row.get("MESSAGE")
            if not isinstance(message, str) or not message.split(": ", 1)[-1].startswith("Main process exited,"):
                continue
            code, status = row.get("EXIT_CODE"), db_uint(row.get("EXIT_STATUS"))
            if code not in ("exited", "killed", "dumped") or status is None or status > 255:
                failures.append((mono, row))
                continue
            # SIGTERM during a manager-requested and confirmed successful stop is normal.
            # A TERM before stop intent, SIGKILL, dump or nonzero exit is never explained away.
            if code == "exited" and status == 0:
                continue
            if (code == "killed" and status == 15 and clean and not scheduled
                    and any(intent <= mono <= ok <= stop
                            and not any(intent <= boundary < stop for boundary in boundaries)
                            for intent in attempts for ok in successes for stop in stopped)):
                continue
            bad.append((mono, row, code, status))
    if oom or bad or failures:
        chosen = min((oom + [item[:2] for item in bad] + failures), key=lambda item: item[0])
        mono, row = chosen
        detail = {"count": 1, "environment": "production"}
        reason = "内存不足被杀（oom-kill）" if oom else ""
        exact = bad[0] if bad else None
        if exact:
            _, _, code, status = exact
            specific = (f"服务主进程退出码 {status}" if code == "exited"
                        else f"服务主进程退出信号 {status}（{code}）")
            reason = f"{reason}；{specific}" if reason else specific
            if code == "exited":
                detail["exitCode"] = status
            else:
                detail["ExecMainStatus"] = str(status)
        if not reason:
            result = row.get("UNIT_RESULT")
            # Do not include arbitrary journal strings.
            known = {"exit-code", "signal", "core-dump", "timeout", "watchdog",
                     "resources", "protocol", "start-limit-hit"}
            reason = f"服务失败（{result}；退出码未取得）" if isinstance(result, str) and result in known else "退出原因未知（服务失败记录）"
        return "abnormal", {"boot": row["_BOOT_ID"], "mono": mono, "at": journal_time(row),
                            "reason": reason, "detail": detail}
    return ("normal" if clean and not scheduled else "unknown"), None


def restart_observations(text, unit):
    entries, complete = manager_entries(text, unit)
    events, transitions, unknown = [], [], not complete
    segment = []
    current_boot = None
    covered_start = None

    def finish(require_reason, boundary=None):
        nonlocal unknown
        outcome, event = classify_exit_episode(segment)
        if event:
            events.append(event)
        elif require_reason and (outcome != "normal" or not complete):
            unknown = True
        if boundary is not None:
            transitions.append({"boot": current_boot, "mono": boundary,
                                "outcome": outcome if complete or event else "unknown"})

    for mono, row in entries:
        if current_boot != row["_BOOT_ID"]:
            finish(False)
            segment = []
            current_boot = row["_BOOT_ID"]
            covered_start = None
        mid = row.get("MESSAGE_ID")
        if mid == UNIT_STARTED_ID:
            if covered_start is None or segment:
                finish(True, mono)
            else:
                # The scheduled restart already carries the preceding exit reason.
                transitions.append({"boot": current_boot, "mono": mono,
                                    "outcome": covered_start})
            segment = []
            covered_start = None
        else:
            segment.append((mono, row))
            if mid == UNIT_RESTART_ID:
                outcome, event = classify_exit_episode(segment)
                finish(True)
                segment = []
                covered_start = outcome if complete or event else "unknown"
    finish(False)
    return {"restarts": len(events), "events": events, "transitions": transitions,
            "restart_unknown": unknown}


def db_handoff_from_manifest(value, unit):
    """Boot/start/counter sampled before the switch; confirmed cutover time sampled after it."""
    fields = (value or "").split("|")
    if len(fields) != 5 or fields[0] != unit or not re.fullmatch(r"[0-9a-f]{32}", fields[1]):
        return None
    start, restarts, cutover = map(db_uint, fields[2:])
    if not start or restarts is None or not cutover or start > cutover:
        return None
    return {"unit": unit, "boot": fields[1], "start": start, "restarts": restarts, "cutover": cutover}


def db_restart_pair(sample):
    return sample["start"], sample["restarts"]


def db_start_plan_state(old, new, entries, now_mono):
    """True = exact planned transitions; None = a matching short-lived intent has not settled."""
    if old["boot"] != new["boot"]:
        return False
    point = db_restart_pair(old)
    target = db_restart_pair(new)
    intents = {}
    for ts, row in entries:
        if row.get("MESSAGE_ID") != DB_PLAN_MESSAGE_ID or row.get("_UID") != "0":
            continue
        plan = row.get("SCK_DB_PLAN_ID")
        if not isinstance(plan, str) or not re.fullmatch(r"[0-9a-f-]{36}", plan):
            continue
        phase = row.get("SCK_DB_PLAN_PHASE")
        start, count = db_uint(row.get("SCK_DB_PLAN_START")), db_uint(row.get("SCK_DB_PLAN_RESTARTS"))
        if not start or count is None:
            continue
        if phase == "before":
            intents[plan] = (ts, (start, count))
        elif phase in ("after", "aborted"):
            before = intents.pop(plan, None)
            if (phase == "after" and before and before[1] == point and count == 0
                    and point[0] < start <= target[0] and before[0] <= start <= ts):
                point = start, count
    if point == target:
        return True
    if target[0] > point[0] and target[1] == 0 and any(
            old_pair == point and 0 <= now_mono - ts < DB_PLAN_PENDING_US
            for ts, old_pair in intents.values()):
        return None
    return False


def db_exit_evidence(old, new, entries, since=None):
    bounded = [(mono, row) for mono, row in entries
               if mono >= (since or old["start"])
               and (new["boot"] != old["boot"] or mono <= new["start"])]
    # Split completed invocations: a later graceful stop or stop-job proof
    # must not explain an earlier unexpected TERM or a failed restart.
    segment = []
    outcomes = []
    for mono, row in bounded:
        if row.get("MESSAGE_ID") == UNIT_STARTED_ID:
            if segment:
                outcomes.append(classify_exit_episode(segment))
            segment = []
        else:
            segment.append((mono, row))
            if row.get("MESSAGE_ID") == UNIT_RESTART_ID:
                outcomes.append(classify_exit_episode(segment))
                segment = []
    if segment:
        outcomes.append(classify_exit_episode(segment))
    bad = [e for status, e in outcomes if status == "abnormal"]
    if bad:
        return "abnormal", bad[-1]
    # Ignore plan-only trailing records, but require real clean-stop evidence.
    statuses = [status for status, _ in outcomes]
    return ("normal" if statuses and all(status == "normal" for status in statuses)
            else "unknown"), None


def stage_db_restart_alert(pending, unit, old, new, evidence, observed_at, delta, since):
    same_boot = new["boot"] == old["boot"]
    outcome, event = evidence
    at = event.get("at") if event else None
    occurred_at = at or new.get("started_at") or observed_at
    noun = "事件时间" if at else ("启动时间" if new.get("started_at") else "检测时间")
    count = 1 if since is not None else max(delta, 1)
    detail = {**(event["detail"] if event else {}), "count": count, "environment": "production"}
    exit_text = event["reason"] if event else "退出原因未知，退出码未取得"
    slug = unit.replace("@", "-")
    key = f"host-health:db-restart:{slug}:{new['boot']}:{new['start']}:{new['restarts']}"
    cause = "主机重启后已重新运行" if not same_boot else f"已重新运行，检测到重启 {count} 次"
    title_kind = "意外重启" if outcome == "abnormal" else "重启原因未知"
    pending.setdefault(key, {
        "title": f"SurrealDB 接流单元 {slug} {title_kind}（{cause}；{noun} {occurred_at}；{exit_text}）",
        "detail": detail, "occurred_at": occurred_at,
    })


def check_db_restart(state, unit, snapshot, journal, send, observed_at, now_mono, handoff=None,
                     covered_events=()):
    """Persist the baseline and pending notifications; independent events have no cooldown."""
    track = state.entry(DB_RESTART_STATE)
    previous = track.get("baseline")
    pending = track.setdefault("pending", {})
    state.data[DB_RESTART_STATE] = track
    if snapshot is not None and snapshot.get("unit") == unit:
        reference = previous
        since = None
        switched = not previous or previous["unit"] != unit
        candidate_id = f"{handoff['boot']}:{handoff['cutover']}" if handoff else None
        fresh_handoff = (
            handoff and previous and handoff["boot"] == snapshot["boot"]
            and handoff["cutover"] <= now_mono and candidate_id != track.get("handoff")
            and (switched or handoff["cutover"] > track.get("seen_mono", 0))
        )
        if fresh_handoff:
            since = handoff["cutover"]
            # A new color starting before/at the routing confirmation is expected.
            # A different process started after it is not hidden by the first poll.
            reference = handoff if snapshot["start"] > since else None
        elif switched:
            reference = None
            if previous:
                print("[host-health] 新接流单元未取得可用的切流交接基线；仅从本次读数起判断", file=sys.stderr)

        planned = False
        if reference:
            same_boot = snapshot["boot"] == reference["boot"]
            delta = snapshot["restarts"] - reference["restarts"] if same_boot else 0
            new_start = not same_boot or snapshot["start"] != reference["start"]
            if delta > 0 or new_start:
                boot = reference["boot"]
                rows, complete = manager_entries(journal(unit, boot), unit, boot)
                outcome, event = db_exit_evidence(reference, snapshot, rows, since)
                # Strong failure evidence is considered BEFORE administrative plan evidence.
                # Plans alone cannot establish a normal exit. Counter growth likewise
                # cannot be explained away by a later successful manual restart.
                if outcome == "abnormal":
                    if (event["boot"], event["mono"]) not in covered_events:
                        stage_db_restart_alert(pending, unit, reference, snapshot, (outcome, event),
                                               observed_at, delta, since)
                elif outcome == "normal" and complete and same_boot and delta <= 0:
                    planned = True
                else:
                    planned = db_start_plan_state(reference, snapshot, rows, now_mono) if delta <= 0 else False
                    if planned is None:
                        print("[host-health] 数据库重启原因未知，等待计划完成确认", file=sys.stderr)
                    else:
                        planned = False
                        stage_db_restart_alert(pending, unit, reference, snapshot, ("unknown", None),
                                               observed_at, delta, since)
        if planned is not None:
            # A counter reset without a process change simply establishes a new baseline.
            track["baseline"] = snapshot
            track["seen_mono"] = now_mono
            if candidate_id:
                track["handoff"] = candidate_id
            state.save()

    for key, alert in list(pending.items()):
        if send(key, "warning", alert["title"], alert["detail"], alert["occurred_at"]):
            del pending[key]
            state.save()


def parse_cert_days(not_after_text, now=None):
    """证书 notAfter 文本（Dec 31 23:59:59 2026 GMT）→ 剩余天数。"""
    now = now or datetime.now(timezone.utc)
    text = not_after_text.strip()
    for fmt in ("%b %d %H:%M:%S %Y %Z", "%b  %d %H:%M:%S %Y %Z"):
        try:
            expiry = datetime.strptime(text, fmt).replace(tzinfo=timezone.utc)
            return (expiry - now).total_seconds() / 86400.0
        except ValueError:
            continue
    return None


def probe_cert(host, now=None):
    """返回 {"days": float|None, "error": None|"dns"|"timeout"|"handshake"|"no-cert"}。

    分层取证：先 DNS 解析（失败=dns），再 openssl s_client（超时=timeout、
    无证书输出=handshake 或对端不是 TLS 服务）。error=None 且 days 非空才是有效测量。
    关键点：s_client 不加 -verify_return_error 时无论验签成败都输出证书 PEM，
    因此证书过期（正是本检查的监测对象）也能量出剩余天数（负值）。
    不能用 python ssl 验证式握手——过期证书握手即失败，会漏报。"""
    try:
        socket.getaddrinfo(host, 443, proto=socket.IPPROTO_TCP)
    except (socket.gaierror, OSError):
        return {"days": None, "error": "dns"}
    try:
        client = subprocess.run(
            ["openssl", "s_client", "-connect", f"{host}:443", "-servername", host],
            input="", capture_output=True, text=True, timeout=TIMEOUT_SECONDS)
    except subprocess.TimeoutExpired:
        return {"days": None, "error": "timeout"}
    except (OSError, subprocess.SubprocessError):
        return {"days": None, "error": "handshake"}
    if "BEGIN CERTIFICATE" not in client.stdout:
        return {"days": None, "error": "handshake"}
    try:
        x509 = subprocess.run(["openssl", "x509", "-noout", "-enddate"],
                              input=client.stdout, capture_output=True, text=True,
                              timeout=TIMEOUT_SECONDS)
    except (OSError, subprocess.SubprocessError):
        return {"days": None, "error": "no-cert"}
    match = re.search(r"notAfter=(.+)", x509.stdout or "")
    days = parse_cert_days(match.group(1), now=now) if match else None
    if days is None:
        return {"days": None, "error": "no-cert"}
    return {"days": days, "error": None}


def collect_tls(hosts, domain, connector=None, now=None):
    days = {}
    for sub in hosts:
        host = f"{sub}.{domain}"
        days[host] = connector(host) if connector is not None else probe_cert(host, now=now)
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
    db_unit = db_unit_from_manifest(units)
    covered_events = check_unit_exit_events(
        state, unit_reports, db_unit,
        lambda key, severity, title, detail, at: send_alert(
            ops_module, ops_env, key, severity, title, detail, at, opener),
        occurred_at, now_ts)
    check_units(unit_reports, emit, restart_max)
    db_snapshot = None
    if db_unit:
        if "db_restart" in collectors:
            db_snapshot = collectors["db_restart"](db_unit)
        elif "snapshot" in unit_reports.get(db_unit, {}):
            db_snapshot = unit_reports[db_unit]["snapshot"]
        else:
            db_snapshot = collect_db_restart_snapshot(db_unit)
    check_db_restart(
        state, db_unit, db_snapshot, collectors.get("db_restart_journal", collect_db_restart_journal),
        lambda key, severity, title, detail, at: send_alert(
            ops_module, ops_env, key, severity, title, detail, at, opener),
        occurred_at, time.monotonic_ns() // 1000,
        db_handoff_from_manifest(ops_env.get("HOST_HEALTH_DB_HANDOFF"), db_unit),
        covered_events=covered_events,
    )
    check_tls(cert_days, state, emit, tls_days)
    check_http5xx(http_journal, state, emit, http_pct)
    state.save()
    print(f"[host-health] 巡检完成 host={socket.gethostname()}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
