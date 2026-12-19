#!/usr/bin/env python3
"""systemd OnFailure 与生产发布告警：读取 server.env 的运营告警出口配置。

默认出口：公司系统 ops_alert（OPS_ALERT_COMPANY_URL + OPS_ALERT_COMPANY_KEY，经 /rpc 以 RECORD access 登录后调用
fn::ops_alert_report）；可选第二出口：OPS_ALERT_WEBHOOK_URL（签名同 server/src/ops-alert/ops-alert.ts）。
均未配置时 no-op（退出码 0）；任一已配置出口失败退出码 1，只写 journal，不输出 URL 与凭证。
备份巡检 --backup-check KIND CATEGORY 强制只向 company/main 发送固定摘要。
交付状态备份和生产发布使用 --company-only，只使用公司出口，缺少配置时退出码 1。
"""

import argparse
import datetime
import fcntl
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
DEFAULT_DEPLOY_STATE_DIR = "/home/ubuntu/surreal_ck/deploy-state"
RUN_ID = re.compile(r"[0-9]{1,20}")
SHA = re.compile(r"[0-9a-f]{40}")
RUN_URL = "https://github.com/MainListActivity/surreal_ck/actions/runs/"
TERMINAL_NOTES = {
    "failed": {"bridge_health_failed", "release_failed"},
    "rolled-back": {"previous_restored"},
}
PAGES_ATTEMPT = re.compile(r"[1-9][0-9]{0,5}")
PAGES_GUARD_OUTCOMES = {
    "baseline_unverified": "未发布：上一个正式版本没有通过预检",
    "publish_unconfirmed": "无法确认本次应用部署",
    "propagation_timeout": "正式应用版本传播等待超时，未自动回滚",
    "superseded": "检测到其他部署，未覆盖其他版本",
    "probe_unavailable": "无法确认公开页面，不自动回滚",
    "status_unconfirmed": "独立状态页未通过检查，未回滚应用",
    "rolled_back_verified": "公开入口异常，已自动回滚并复核",
    "rollback_propagation_timeout": "已请求回滚，但正式域名传播等待超时，恢复未确认",
    "rollback_unverified": "公开入口异常，无法确认回滚",
    "guard_error": "路由保护未完成",
}
UNIT = re.compile(r"[A-Za-z0-9:_.@\\-]+\.(service|timer)")
UNIT_PROPERTIES = ("Result", "ExecMainStatus", "ExecMainExitTimestamp", "InvocationID")
TIMEOUT_SECONDS = 10

BACKUP_KINDS = {"idp-d1": "身份库 D1", "surrealdb": "数据库", "meeting": "会议存证", "monitor": "巡检器"}
BACKUP_CATEGORIES = {
    "backup_failed": "备份任务失败",
    "receipt_missing": "缺少回执", "receipt_invalid": "回执无效", "receipt_stale": "回执过期",
    "object_missing": "缺少对象", "size_mismatch": "大小不符", "digest_mismatch": "摘要不符",
    "remote_unavailable": "远端不可用", "config_invalid": "配置无效", "monitor_failed": "巡检失败",
}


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


SECRETISH = re.compile(r"(?i)(bearer\s+\S+|(?:key|token|secret|password|passhash)\s*[=:]\s*\S+)")
EXCERPT_LINE_LIMIT = 240
EXCERPT_TOTAL_LIMIT = 800


def journal_excerpt(unit, lines=60):
    """读取失败单元尾部 journal 并脱敏截断，用于告警 detail 的失败原因。

    只读操作；失败（无权限/无 journal）返回空串，不影响告警本身。
    脱敏为尽力而为：告警脚本读取的单元 stderr 按约定不含密钥，
    这里再兜底遮蔽常见凭证模式并限长。"""
    try:
        output = subprocess.run(
            ["journalctl", "-u", unit, "-n", str(lines), "--no-pager", "-o", "cat"],
            check=True, capture_output=True, text=True, timeout=5, stdin=subprocess.DEVNULL,
        ).stdout
    except (OSError, subprocess.SubprocessError):
        return ""
    picked = []
    for line in reversed(output.splitlines()):
        line = line.strip()
        if not line:
            continue
        line = SECRETISH.sub("[masked]", line)[:EXCERPT_LINE_LIMIT]
        picked.append(line)
        if len(picked) >= 4:
            break
    excerpt = "\n".join(reversed(picked))
    return excerpt[:EXCERPT_TOTAL_LIMIT]


def build_alert(unit, state, host, now, excerpt=""):
    detail = {"host": host, "unit": unit, **state, "journal": f"journalctl -u {unit} -n 200"}
    if excerpt:
        detail["failure_excerpt"] = excerpt
    return {
        "key": f"host:{host}:systemd-failure:{unit}"[:200],
        "severity": "critical",
        "title": f"主机任务失败：{unit}"[:200],
        "detail": detail,
        "source": "surreal-ck-host",
        "occurred_at": now.isoformat().replace("+00:00", "Z"),
    }


def build_main_gap_alert(run_id, sha, minutes, now):
    return {
        "key": f"production-main-head-gap:{sha}",
        "severity": "critical",
        "title": f"main 新提交 {minutes} 分钟未上线",
        "detail": {
            "run_url": RUN_URL + run_id,
            "target_sha": sha,
            "state": "main_head_not_live",
            "note": "main_head_not_same_or_ancestor_of_origin_release",
        },
        "source": "surreal-ck-host",
        "occurred_at": now.isoformat().replace("+00:00", "Z"),
    }


def build_deploy_alert(run_id, sha, state_dir, now):
    release_id = f"{sha[:7]}-ci{run_id}"
    try:
        release = read_env(state_dir / f"{release_id}.state")
    except FileNotFoundError:
        release = {}
    state, note = release.get("state"), release.get("alert_note")
    if (release.get("sha") != sha or release.get("approval_ref") != f"deploy-production-{run_id}"
            or note not in TERMINAL_NOTES.get(state, ())):
        state, note = "job_failed", "origin_job_failed"
    return {
        "key": f"production-origin-deploy:{run_id}",
        "severity": "critical",
        "title": "Hono origin 生产发布失败",
        "detail": {"run_url": RUN_URL + run_id, "target_sha": sha, "state": state, "note": note},
        "source": "surreal-ck-host",
        "occurred_at": now.isoformat().replace("+00:00", "Z"),
    }


def build_pages_guard_alert(run_id, attempt, sha, outcome, now):
    return {
        "key": f"production-app-pages-guard:{run_id}:{attempt}",
        "severity": "warning" if outcome in {"rolled_back_verified", "superseded", "status_unconfirmed"} else "critical",
        "title": f"应用公开入口保护：{PAGES_GUARD_OUTCOMES[outcome]}",
        "detail": {"run_url": RUN_URL + run_id, "attempt": attempt, "target_sha": sha, "state": outcome},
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


def deliver(alert, company, url, webhook_secret, now, opener):
    exits = []
    if company:
        exits.append(("company", lambda: send_company(company, alert, opener)))
    if url:
        exits.append(("webhook", lambda: send(url, webhook_secret, alert, now, opener)))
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


def deliver_once(delivery_name, alert, state_dir, company, now, opener):
    try:
        delivery_dir = state_dir / "ops-alert-deliveries"
        delivery_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        with (delivery_dir / delivery_name).open("a+", encoding="utf-8") as receipt:
            fcntl.flock(receipt, fcntl.LOCK_EX)
            receipt.seek(0)
            if receipt.read(1) == "1":
                return 0
            result = deliver(alert, company, "", "", now, opener)
            if result == 0:
                receipt.write("1\n")
            return result
    except OSError as error:
        print(f"[ops-alert] 无法处理发布告警状态：{error.strerror}", file=sys.stderr)
        return 1


def deploy_alert(run_id, sha, state_dir, company, now, opener):
    return deliver_once(run_id, build_deploy_alert(run_id, sha, state_dir, now), state_dir, company, now, opener)


def main_gap_alert(run_id, sha, minutes, state_dir, company, now, opener):
    return deliver_once(
        f"main-gap-{sha}",
        build_main_gap_alert(run_id, sha, minutes, now),
        state_dir,
        company,
        now,
        opener,
    )


def main(argv=None, now=None, opener=None, state_reader=unit_state, hostname=socket.gethostname, journal_reader=journal_excerpt):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--env-file", default=DEFAULT_ENV_FILE)
    target = parser.add_mutually_exclusive_group(required=True)
    target.add_argument("--unit")
    target.add_argument("--release", nargs=2, metavar=("RUN_ID", "TARGET_SHA"))
    target.add_argument("--pages-guard", nargs=4, metavar=("RUN_ID", "ATTEMPT", "TARGET_SHA", "OUTCOME"))
    target.add_argument("--main-gap", nargs=3, metavar=("RUN_ID", "TARGET_SHA", "MINUTES"))
    target.add_argument("--backup-check", nargs=2, metavar=("KIND", "CATEGORY"),
                        help="备份巡检的固定分类；只允许 company/main，不使用 webhook 或 journal")
    parser.add_argument("--deploy-state-dir", type=Path, default=Path(DEFAULT_DEPLOY_STATE_DIR))
    parser.add_argument("--company-only", action="store_true", help="仅发送到公司系统，要求公司出口已配置")
    args = parser.parse_args(argv)
    if args.backup_check:
        kind, category = args.backup_check
        if kind not in BACKUP_KINDS or category not in BACKUP_CATEGORIES:
            print("[ops-alert] 备份巡检分类无效", file=sys.stderr)
            return 2
    if args.unit is not None and not UNIT.fullmatch(args.unit):
        print("[ops-alert] 单元名无效", file=sys.stderr)
        return 2
    if args.release:
        run_id, sha = args.release
        if not args.company_only or not RUN_ID.fullmatch(run_id) or not SHA.fullmatch(sha):
            print("[ops-alert] 发布告警参数无效", file=sys.stderr)
            return 2
    if args.pages_guard:
        pages_run, pages_attempt, pages_sha, outcome = args.pages_guard
        if (not args.company_only or not RUN_ID.fullmatch(pages_run) or not PAGES_ATTEMPT.fullmatch(pages_attempt)
                or not SHA.fullmatch(pages_sha) or outcome not in PAGES_GUARD_OUTCOMES):
            print("[ops-alert] Pages 公开入口告警参数无效", file=sys.stderr)
            return 2
    if args.main_gap:
        gap_run_id, gap_sha, gap_minutes_text = args.main_gap
        if (not args.company_only or not RUN_ID.fullmatch(gap_run_id) or not SHA.fullmatch(gap_sha)
                or not gap_minutes_text.isdigit() or not 1 <= int(gap_minutes_text) <= 1440):
            print("[ops-alert] main 发布缺口告警参数无效", file=sys.stderr)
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
    if args.pages_guard:
        if not company or (company["ns"], company["db"]) != ("company", "main"):
            print("[ops-alert] Pages 公开入口告警仅允许已配置的 company/main 出口", file=sys.stderr)
            return 1
        timestamp = now or datetime.datetime.now(datetime.timezone.utc)
        return deliver_once(
            f"pages-guard-{pages_run}-{pages_attempt}",
            build_pages_guard_alert(pages_run, pages_attempt, pages_sha, outcome, timestamp),
            args.deploy_state_dir, company, timestamp, opener,
        )
    if args.backup_check:
        if not company or (company["ns"], company["db"]) != ("company", "main"):
            print("[ops-alert] 备份巡检仅允许已配置的 company/main 出口", file=sys.stderr)
            return 1
        now = now or datetime.datetime.now(datetime.timezone.utc)
        # 公司 ops_alert 的 detail 只保留白名单字段；分组信息进入固定 key 和 title。
        alert = {
            "key": f"backup-check:{kind}:{category}", "severity": "critical",
            "title": f"备份巡检：{BACKUP_KINDS[kind]}／{BACKUP_CATEGORIES[category]}",
            "source": "surreal-ck-host", "detail": {"environment": "production"},
            "occurred_at": now.isoformat().replace("+00:00", "Z"),
        }
        return deliver(alert, company, "", "", now, opener)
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
    if args.release:
        return deploy_alert(run_id, sha, args.deploy_state_dir, company, now, opener)
    if args.main_gap:
        gap_run_id, gap_sha, gap_minutes_text = args.main_gap
        return main_gap_alert(gap_run_id, gap_sha, int(gap_minutes_text), args.deploy_state_dir, company, now, opener)
    alert = build_alert(args.unit, state_reader(args.unit), hostname(), now, excerpt=journal_reader(args.unit))
    return deliver(alert, company, url, env.get("OPS_ALERT_WEBHOOK_SECRET", "").strip(), now, opener)


if __name__ == "__main__":
    sys.exit(main())
