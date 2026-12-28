#!/usr/bin/env python3
"""登录后合成监控驱动：跑 zh/en 两遍 Playwright 合成流程，管理连续失败状态机与告警。

告警链路复用 production-probe 的受控 SSH → origin sck-ops-alert → 公司 ops_alert 出口；
severity warning（一般任务，非 P0）。状态存 .synth-state/（Actions cache 持久化）。

语义：
- 连续 2 次失败才告警；同一 incident 未恢复前不重复开单。
- 投递失败（SSH/公司出口）下一轮重发——incidentDelivered 跟踪，重发语义。
- 恢复后发一次恢复通知（同 key，标题带「已恢复」）。
- 触发来源区分标题：schedule/dispatch=每日巡检；workflow_run（Deploy production 成功）=发布回归。
- --validate-alert-path：立即发送一次 [演练] 标题告警，不触碰状态机。
- 每轮顺带盯「Production QA acceptance」：该流程拿不到告警通道，由这里代报失败、挂起和长期未跑。
- 凭据缺失（spec 全 skip）既不记成功也不记失败——未启用状态不改变 incident。
"""

from __future__ import annotations

import argparse
import base64
import datetime as dt
import json
import os
from pathlib import Path
import subprocess
import sys
import urllib.request

# 复用 production-probe 的远端投递器（同一文件同一维护点，不复制实现）。
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import importlib.util as _ilu

_spec = _ilu.spec_from_file_location("production_probe", Path(__file__).resolve().parent.parent / "production-probe.py")
production_probe = _ilu.module_from_spec(_spec)
sys.modules[_spec.name] = production_probe  # dataclass 装饰器按模块名回查 sys.modules
_spec.loader.exec_module(production_probe)  # type: ignore[union-attr]

# 公司 schema 075 限定 source ∈ {surreal-ck-server, surreal-ck-host}；投递通道与拨测同为
# origin 主机，用同一 source、以 key 区分事件类别（与公开面拨测同一先例）。
ALERT_SOURCE = "surreal-ck-host"
INCIDENT_KEY = "post-login-synth:monitor"
# 演练与真实告警分 key（dot/老板复核）：演练 incident 不得吸收真实告警——
# 共用 key 时真实故障会被合并进标题 [演练] 的任务，值班者会当演练忽略。
DRILL_INCIDENT_KEY = "post-login-synth:drill"
NOT_ENABLED_KEY = "post-login-synth:not-enabled"
ACCOUNT_EXPIRY_KEY = "post-login-synth:account-expiry"
ACCOUNT_EXPIRY_THRESHOLD_DAYS = 10  # 账号剩余不足该天数即告警
ACCOUNT_RENEW_THRESHOLD_DAYS = 7  # 每轮开始前不足该天数即经 origin 窄化 helper 自动续期

PROD_QA_KEY = "prod-qa:acceptance"
PROD_QA_STUCK = dt.timedelta(hours=3)
PROD_QA_STALE = dt.timedelta(days=7)
PROD_QA_UNKNOWN_THRESHOLD = 3
PROD_QA_TITLES = {
    "failed": "线上验收最近一次运行失败",
    "stuck": "线上验收停住未结束",
    "stale": "线上验收超过 7 天没有成功跑过",
    "unknown": "线上验收状态连续 3 轮查不到",
}

# origin 侧到期探针（ssh 单行命令）：调用主机窄化 helper sck-test-subject-expiry——
# 凭据读取封装在 root 安装的 helper 内部，巡检进程与传输链路永不接触数据库凭据；
# helper 只回「唯一匹配/到期日/未知」，不回传 email。安装见 scripts/deploy/synth-monitor/。
EXPIRY_HELPER_PATH = "/usr/local/sbin/sck-test-subject-expiry"
EXPIRY_PROBE_UNKNOWN_KEY = "post-login-synth:expiry-probe-unknown"
EXPIRY_UNKNOWN_ALERT_THRESHOLD = 3  # 连续 unknown 达到该次数即告警（dot：查询失败/无记录/多记录/超时/坏日期都归 unknown）

# dot 口径：reason 必须映射到固定枚举后才进公开日志——探针输出经 ssh/stdout 传输，
# 不可信原文直接进告警与 CI 日志。枚举外一律塌缩为 non-enum-reason。
EXPIRY_PROBE_REASON_ENUM = frozenset({
    "bad-input", "env-unreadable", "env-missing", "query-failed", "bad-payload",
    "no-record", "multiple-records", "bad-date", "not-unique",
    "email-charset-rejected", "ssh-error", "helper-exit-nonzero",
    "empty-probe-output", "bad-probe-json", "not-protected", "renew-failed", "renew-blocked",
})


def enum_reason(raw: str) -> str:
    """reason 映射固定枚举——枚举外（含未知前缀串）塌缩为 non-enum-reason。"""
    return raw if raw in EXPIRY_PROBE_REASON_ENUM else "non-enum-reason"

NOT_ENABLED_THRESHOLD = 2  # 连续 2 个调度日未启用即告警（监控没跑不能静默）
STATE_DIR = Path(".synth-state")
# 演练与真实状态隔离（dot 复核）：drill_fail 走 state-drill.json——演练计数不污染真实 incident。
STATE_FILE = STATE_DIR / os.environ.get("SYNTH_STATE_NAME", "state.json")
SUMMARY_FILE = "synth-summary.jsonl"
THRESHOLD = 2

# 合成流量 UA 标记：edge-proxy 据此给 RUM 行打 syn=1、API 分钟聚合不收录。
SYNTH_UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 SckSynth/1"


def iso_now() -> str:
    return dt.datetime.now(dt.timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def load_state() -> dict:
    try:
        raw = json.loads(STATE_FILE.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {"consecutiveFailures": 0, "incidentOpen": False, "incidentDelivered": False, "incidentStartedAt": None, "consecutiveNotEnabled": 0, "notEnabledAlerted": False, "accountExpiryAlertedFor": None, "expiryProbeConsecutiveUnknown": 0, "expiryProbeUnknownAlerted": False, "prodQaAlerted": None, "prodQaUnknown": 0}
    return {
        "consecutiveFailures": int(raw.get("consecutiveFailures") or 0),
        "incidentOpen": raw.get("incidentOpen") is True,
        "incidentDelivered": raw.get("incidentDelivered") is True,
        "incidentStartedAt": raw.get("incidentStartedAt") if isinstance(raw.get("incidentStartedAt"), str) else None,
        "consecutiveNotEnabled": int(raw.get("consecutiveNotEnabled") or 0),
        "notEnabledAlerted": raw.get("notEnabledAlerted") is True,
        "accountExpiryAlertedFor": raw.get("accountExpiryAlertedFor") if isinstance(raw.get("accountExpiryAlertedFor"), str) else None,
        "expiryProbeConsecutiveUnknown": raw.get("expiryProbeConsecutiveUnknown") if isinstance(raw.get("expiryProbeConsecutiveUnknown"), int) else 0,
        "expiryProbeUnknownAlerted": bool(raw.get("expiryProbeUnknownAlerted")),
        "prodQaAlerted": raw.get("prodQaAlerted") if raw.get("prodQaAlerted") in PROD_QA_TITLES else None,
        "prodQaUnknown": raw.get("prodQaUnknown") if isinstance(raw.get("prodQaUnknown"), int) else 0,
    }


def save_state(state: dict) -> None:
    STATE_DIR.mkdir(exist_ok=True)
    STATE_FILE.write_text(json.dumps(state, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def send_alert(alert: dict) -> None:
    production_probe.send_company_ops_alert(alert, {}, local=False)


def build_alert(state: dict, *, title: str, key: str = INCIDENT_KEY) -> dict:
    return {
        "key": key,
        "severity": "warning",
        "title": title,
        "detail": {
            "environment": "production",
            "consecutiveFailures": int(state["consecutiveFailures"]),
            "failures": int(state["consecutiveFailures"]),
            "threshold": THRESHOLD,
        },
        "source": ALERT_SOURCE,
        "occurred_at": iso_now(),
    }


def trigger_kind() -> str:
    return os.environ.get("SYNTH_TRIGGER", "schedule")


def failure_title() -> str:
    if trigger_kind() == "workflow_run":
        return "登录后合成监控连续失败（发布回归）"
    return "登录后合成监控连续失败（每日巡检）"


def run_playwright(locale: str, web_dir: Path) -> tuple[bool, str]:
    """跑一遍合成流程。返回 (ok, outcome)：outcome ∈ pass/fail/skip。"""
    env = dict(os.environ)
    env["QA_LOCALE"] = locale
    env["QA_SYNTH_UA"] = SYNTH_UA
    env["QA_SYNTH_SUMMARY"] = str(Path(SUMMARY_FILE).resolve())
    env["QA_ENABLE_WRITE"] = "1"
    completed = subprocess.run(
        [
            "node_modules/.bin/playwright", "test",
            "--config", "e2e/prod-qa/playwright.config.ts",
            # playwright 每次启动清空 outputDir——按 locale 分目录，否则 zh 的截图被 en 覆盖
            f"--output=test-results/prod-qa-{locale}",
            "e2e/prod-qa/items/synth-monitor.spec.ts",
        ],
        cwd=web_dir,
        env=env,
        capture_output=True,
        text=True,
        timeout=420,
        check=False,
    )
    output = (completed.stdout or "") + (completed.stderr or "")
    # 凭据缺失 → spec skip（未启用），不算失败也不算成功。
    skipped = "缺少 QA_LOGIN_EMAIL" in output or "1 skipped" in output and "1 passed" not in output and "failed" not in output
    if completed.returncode == 0 and skipped:
        return False, "skip"
    if completed.returncode == 0:
        return True, "pass"
    if skipped and "failed" not in output:
        return False, "skip"
    return False, "fail"


def build_not_enabled_alert(state: dict, *, recovered: bool = False) -> dict:
    title = "登录后合成监控未启用（QA 凭据未配置）"
    if recovered:
        title = f"{title}——已恢复启用"
    return {
        "key": NOT_ENABLED_KEY,
        "severity": "warning",
        "title": title,
        "detail": {
            "environment": "production",
            "count": int(state["consecutiveNotEnabled"]),
            "threshold": NOT_ENABLED_THRESHOLD,
        },
        "source": ALERT_SOURCE,
        "occurred_at": iso_now(),
    }


def mark_not_enabled() -> int:
    """凭据未配置：记未启用连续天数，连续 >=2 天经 ops_alert 告警（一般任务）。

    监控没跑却显示绿勾是盲点——job summary 醒目 NOT ENABLED 之外，
    这里保证长期未启用本身成为告警事件。投递失败下轮重发（notEnabledAlerted 跟踪）。
    """
    state = load_state()
    state["consecutiveNotEnabled"] += 1
    print(f"::warning::合成监控未启用（连续第 {state['consecutiveNotEnabled']} 天）：QA_LOGIN_EMAIL/QA_LOGIN_PASSWORD(secret) 或 QA_WORKSPACE_SLUG(variable) 未配置")
    if state["consecutiveNotEnabled"] >= NOT_ENABLED_THRESHOLD and not state["notEnabledAlerted"]:
        alert = build_not_enabled_alert(state)
        try:
            send_alert(alert)
            state["notEnabledAlerted"] = True
            print(f"[synth] 未启用告警已投递：key={NOT_ENABLED_KEY}")
        except Exception as error:
            print(f"::error::未启用告警投递失败（下轮重发）：{type(error).__name__} {error}")
    save_state(state)
    return 0


def clear_not_enabled(state: dict) -> None:
    """启用状态恢复：若曾告警则发一次恢复通知，重置未启用计数。"""
    if state["consecutiveNotEnabled"] == 0 and not state["notEnabledAlerted"]:
        return
    if state["notEnabledAlerted"]:
        try:
            send_alert(build_not_enabled_alert(state, recovered=True))
            print("[synth] 未启用恢复通知已投递")
        except Exception as error:
            print(f"::warning::未启用恢复通知投递失败：{type(error).__name__}")
    state["consecutiveNotEnabled"] = 0
    state["notEnabledAlerted"] = False


def collect_cred_bases() -> list[str]:
    """全部 QA 凭证原文（synth 用 LOGIN，prod-qa 还有 MEMBER/OPS 等角色）。"""
    creds: dict[str, str] = {}
    for key, value in os.environ.items():
        if key.startswith("QA_") and (key.endswith("_EMAIL") or key.endswith("_PASSWORD")) and value:
            creds[key] = value
    bases: list[str] = []
    for value in creds.values():
        if len(value) >= 4 and value not in bases:
            bases.append(value)
    for key, value in creds.items():
        if key.endswith("_EMAIL") and "@" in value:
            local = value.split("@")[0]
            if len(local) >= 4 and local not in bases:
                bases.append(local)
            pre = local.split("+")[0]
            if len(pre) >= 4 and pre not in bases:
                bases.append(pre)
    return bases


def build_needles(bases: list[str]) -> list[bytes]:
    """len>=4 全前缀（含 HTML/URL 编码变体），最长优先。"""
    from html import escape as html_escape
    from urllib.parse import quote as url_quote

    needles: list[bytes] = []
    for base in bases:
        for variant in {base, html_escape(base), url_quote(base)}:
            encoded = variant.encode("utf-8")
            for end in range(4, len(encoded) + 1):
                prefix = encoded[:end]
                if prefix not in needles:
                    needles.append(prefix)
    needles.sort(key=len, reverse=True)
    return needles


def iter_blob_entries(root: Path):
    """产出 (名称, 字节)：普通文件原文 + zip 逐条目。png 也扫（编码内容可能有明文段）。"""
    import zipfile as _zf

    for path in sorted(root.rglob("*")):
        if not path.is_file():
            continue
        try:
            if path.suffix == ".zip":
                with _zf.ZipFile(path, "r") as archive:
                    for name in archive.namelist():
                        yield f"{path.name}:{name}", archive.read(name)
            else:
                yield str(path), path.read_bytes()
        except (OSError, _zf.BadZipFile):
            continue


def verify_no_credentials(root: Path) -> list[str]:
    """验证 root 下不存在任何凭证 len>=4 前缀。返回命中描述列表（空=通过）。"""
    needles = build_needles(collect_cred_bases())
    if not needles:
        return ["无可用凭证 needle——无法验证，按失败处理"]
    hits: list[str] = []
    for name, data in iter_blob_entries(root):
        for needle in needles:
            if needle in data:
                hits.append(f"{name} 含 len={len(needle)} 前缀命中")
                break
        if len(hits) >= 10:
            break
    return hits


# artifact 白名单：只有这些类型允许离开 runner。png/zip/md/txt/json/jsonl 覆盖
# 截图、trace、error-context、summary——其余一律不上传。
ARTIFACT_WHITELIST_SUFFIXES = {".png", ".zip", ".md", ".txt", ".json", ".jsonl"}


def stage_verify_artifacts(web_dir: Path, dest: Path) -> int:
    """白名单 staging + 清洗 + 验证。验证不过返回非零——workflow 据此零上传。

    SCRUB_DRILL_INJECT=1 时清洗后注入一段含邮箱原文的 canary 再验证——
    验证必须失败，证明「脱敏失败=零上传」的闸口有效（故意失败演练）。
    """
    import shutil

    if dest.exists():
        shutil.rmtree(dest)
    dest.mkdir(parents=True)
    copied = 0
    for root_name in ("e2e/prod-qa/test-results", "test-results"):
        root = web_dir / root_name
        if not root.exists():
            continue
        for path in root.rglob("*"):
            if not path.is_file() or path.suffix not in ARTIFACT_WHITELIST_SUFFIXES:
                continue
            rel = path.relative_to(web_dir)
            target = dest / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(path, target)
            copied += 1
    summary = Path(SUMMARY_FILE)
    if summary.exists():
        shutil.copy2(summary, dest / SUMMARY_FILE)
        copied += 1
    print(f"[synth] staging 白名单拷贝 {copied} 个文件（其余类型不上传）")

    # 对 staging 清洗（复用同一实现——把 dest 伪造成 web_dir 结构）
    scrubbed_before = verify_no_credentials(dest)
    if scrubbed_before:
        # 有凭证命中才需要清洗；scrub_artifacts 走固定目录结构，这里直接对 dest 做
        _scrub_tree(dest)
    if os.environ.get("SCRUB_DRILL_INJECT") == "1":
        email = os.environ.get("QA_LOGIN_EMAIL", "")
        if email:
            (dest / "drill-canary.txt").write_text(f"canary: {email}\n", encoding="utf-8")
            print("[synth] [演练] 已注入未脱敏 canary——验证必须失败、artifact 必须零上传")
    hits = verify_no_credentials(dest)
    if hits:
        print(f"::error::artifact 脱敏验证失败（{len(hits)} 处命中，零上传）：")
        for hit in hits[:5]:
            print(f"::error::  {hit}")
        return 1
    print("[synth] artifact 脱敏验证通过（len>=4 前缀零命中）")
    return 0


def _scrub_tree(root: Path) -> int:
    """对任意目录树做凭证字节清洗（zip 逐条目重写）。返回清洗文件数。"""
    import zipfile

    needles = build_needles(collect_cred_bases())
    if not needles:
        return 0
    replacement = b"***"

    def scrub_bytes(data: bytes) -> bytes:
        for needle in needles:
            data = data.replace(needle, replacement)
        return data

    scrubbed = 0
    for path in root.rglob("*"):
        if not path.is_file():
            continue
        try:
            if path.suffix == ".zip":
                entries: list[tuple[str, bytes]] = []
                changed = False
                with zipfile.ZipFile(path, "r") as archive:
                    for info in archive.infolist():
                        raw = archive.read(info.filename)
                        new = scrub_bytes(raw)
                        if new != raw:
                            changed = True
                        entries.append((info.filename, new))
                if changed:
                    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as archive:
                        for name, data in entries:
                            archive.writestr(name, data)
                    scrubbed += 1
            else:
                raw = path.read_bytes()
                new = scrub_bytes(raw)
                if new != raw:
                    path.write_bytes(new)
                    scrubbed += 1
        except (OSError, zipfile.BadZipFile):
            continue
    print(f"[synth] staging 清洗完成：{scrubbed} 个文件含凭证原文已抹除")
    return scrubbed


def scrub_artifacts(web_dir: Path) -> None:
    """artifact 泄露封堵的最后一道：上传前把邮箱/密码原文从 test-results 全盘抹除。

    error-context.md 的 aria 快照会序列化 input 当前值（即完整密码/邮箱），
    trace 即使逐字符输入也可能在边缘路径捕获——机制上兜底：字节级替换为 ***，
    zip（trace.zip）逐条目重写。替换内容不打印，日志只报文件数。
    """
    import zipfile

    # 扫描所有 QA 凭证类环境变量（synth 用 LOGIN，prod-qa 还有 MEMBER/OPS 等角色）
    creds: dict[str, str] = {}
    for key, value in os.environ.items():
        if key.startswith("QA_") and (key.endswith("_EMAIL") or key.endswith("_PASSWORD")) and value:
            creds[key] = value
    email = creds.get("QA_LOGIN_EMAIL", "")
    password = creds.get("QA_LOGIN_PASSWORD", "")
    extra_values = [v for k, v in creds.items() if k not in ("QA_LOGIN_EMAIL", "QA_LOGIN_PASSWORD")]
    # 逐字符输入时 trace 的 locator 解析日志会记录 input 的渐进 value（前缀链）——
    # 只替换完整串不够。对所有候选串生成 len>=4 的全部前缀：任何连续明文片段
    # 达到 4 字符即被抹除，前缀链在机制上不可能存活。同时覆盖 HTML/URL 编码变体。
    from html import escape as html_escape
    from urllib.parse import quote as url_quote

    bases = []
    for value in (email, password, *extra_values, email.split("@")[0] if "@" in email else "", email.split("+")[0] if "+" in email else ""):
        if len(value) >= 4 and value not in bases:
            bases.append(value)
    for key, value in creds.items():
        if key.endswith("_EMAIL") and "@" in value:
            local = value.split("@")[0]
            if len(local) >= 4 and local not in bases:
                bases.append(local)
            pre = local.split("+")[0]
            if len(pre) >= 4 and pre not in bases:
                bases.append(pre)
    if not bases:
        return
    needles = build_needles(bases)
    replacement = b"***"

    def scrub_bytes(data: bytes) -> bytes:
        for needle in needles:
            data = data.replace(needle, replacement)
        return data

    scrubbed = 0
    for root_name in ("e2e/prod-qa/test-results", "test-results"):
        root = web_dir / root_name
        if not root.exists():
            continue
        for path in root.rglob("*"):
            if not path.is_file():
                continue
            try:
                if path.suffix == ".zip":
                    entries: list[tuple[str, bytes]] = []
                    changed = False
                    with zipfile.ZipFile(path, "r") as archive:
                        for info in archive.infolist():
                            raw = archive.read(info.filename)
                            new = scrub_bytes(raw)
                            if new != raw:
                                changed = True
                            entries.append((info.filename, new))
                    if changed:
                        with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as archive:
                            for name, data in entries:
                                archive.writestr(name, data)
                        scrubbed += 1
                else:
                    raw = path.read_bytes()
                    new = scrub_bytes(raw)
                    if new != raw:
                        path.write_bytes(new)
                        scrubbed += 1
            except (OSError, zipfile.BadZipFile):
                continue
    print(f"[synth] artifact 凭证清洗完成：{scrubbed} 个文件含凭证原文已抹除")


def probe_account_expiry(email: str) -> tuple[str | None, str | None]:
    """经 SSH 调 origin 窄化 helper 查 test_subject 到期时刻。
    返回 (expires_at_iso, error)——error 非空即失败；一切异常形态归 unknown。"""
    import re as _re
    if not _re.fullmatch(r"[A-Za-z0-9@._+\-]+", email):
        return None, "email-charset-rejected"
    try:
        completed = subprocess.run(
            [
                "ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=20",
                "origin", "sudo", "-n", EXPIRY_HELPER_PATH, email,
            ],
            capture_output=True,
            text=True,
            timeout=70,
            check=False,
        )
    except (OSError, subprocess.SubprocessError) as error:
        return None, "ssh-error"
    if completed.returncode != 0:
        return None, "helper-exit-nonzero"
    line = (completed.stdout or "").strip().splitlines()
    if not line:
        return None, "empty-probe-output"
    try:
        payload = json.loads(line[-1])
    except json.JSONDecodeError:
        return None, "bad-probe-json"
    if payload.get("status") != "unique":
        # unknown 的 reason 是类别词（no-record/multiple-records/query-failed/timeout/bad-env），
        # 不含 email、不含行内容——可安全进日志。
        reason = payload.get("reason") if isinstance(payload.get("reason"), str) else "not-unique"
        return None, enum_reason(reason)
    expires = payload.get("expires_at")
    if not isinstance(expires, str) or not expires:
        return None, "bad-date"
    return expires, None


def renew_account_expiry(email: str) -> tuple[str | None, str | None]:
    """经 SSH 调 origin 窄化 helper 续期受保护夹具。返回 (expires_at_iso, error)。"""
    import re as _re
    if not _re.fullmatch(r"[A-Za-z0-9@._+\-]+", email):
        return None, "email-charset-rejected"
    try:
        completed = subprocess.run(
            [
                "ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=20",
                "origin", "sudo", "-n", EXPIRY_HELPER_PATH, "--renew", email,
            ],
            capture_output=True,
            text=True,
            timeout=70,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None, "ssh-error"
    if completed.returncode != 0:
        return None, "helper-exit-nonzero"
    line = (completed.stdout or "").strip().splitlines()
    if not line:
        return None, "empty-probe-output"
    try:
        payload = json.loads(line[-1])
    except json.JSONDecodeError:
        return None, "bad-probe-json"
    if payload.get("status") != "renewed":
        reason = payload.get("reason") if isinstance(payload.get("reason"), str) else "not-unique"
        return None, enum_reason(reason)
    expires = payload.get("expires_at")
    if not isinstance(expires, str) or not expires:
        return None, "bad-date"
    return expires, None


def check_account_expiry(state: dict) -> None:
    """账号到期预警：剩余不足阈值写 ops_alert（独立 key），续期顺延后发恢复并重置。
    失败只警告不阻断监控主流程——读不到到期时间不等于账号没问题，但也不该误报。"""
    email = os.environ.get("QA_LOGIN_EMAIL", "")
    if not email:
        return
    expires_at, error = probe_account_expiry(email)
    bad_date = False
    if not error and expires_at:
        try:
            expiry_dt = dt.datetime.fromisoformat(expires_at.replace("Z", "+00:00"))
            if expiry_dt.tzinfo is None:
                bad_date = True  # dot 口径：无时区时间归 unknown——naive 与 aware 比较会崩。
        except ValueError:
            bad_date = True
    if error or not expires_at or bad_date:
        # dot 口径：查询失败、无记录、多记录、超时、坏日期全部归 unknown，
        # 连续 unknown 达到阈值必须告警——探针静默坏掉等于账号到期无人知晓。
        reason = enum_reason(error or "bad-date")
        consecutive = int(state.get("expiryProbeConsecutiveUnknown") or 0) + 1
        state["expiryProbeConsecutiveUnknown"] = consecutive
        save_state(state)
        print(f"::warning::账号到期探针 unknown（连续 {consecutive} 次）：{reason}")
        if consecutive >= EXPIRY_UNKNOWN_ALERT_THRESHOLD and not state.get("expiryProbeUnknownAlerted"):
            unknown_alert = build_alert(
                state,
                title="合成监控账号到期探针连续 unknown",
                key=EXPIRY_PROBE_UNKNOWN_KEY,
            )
            unknown_alert["detail"].update({
                "consecutiveUnknown": consecutive,
                "lastReason": reason,
                "action": "检查 origin /usr/local/sbin/sck-test-subject-expiry 是否安装、sudoers 是否放行、_system.test_subject 是否可查询",
            })
            try:
                send_alert(unknown_alert)
                state["expiryProbeUnknownAlerted"] = True
                save_state(state)
                print(f"[synth] 探针 unknown 告警已投递：key={EXPIRY_PROBE_UNKNOWN_KEY}")
            except Exception as send_error:
                print(f"::error::探针 unknown 告警投递失败（下轮重试）：{type(send_error).__name__}")
        return
    # 探针恢复正常——清零 unknown 计数；若曾告警则发恢复（投递失败不清状态，下轮重发）。
    if int(state.get("expiryProbeConsecutiveUnknown") or 0) > 0 or state.get("expiryProbeUnknownAlerted"):
        was_alerted = bool(state.get("expiryProbeUnknownAlerted"))
        state["expiryProbeConsecutiveUnknown"] = 0
        if was_alerted:
            recovery_probe = build_alert(state, title="合成监控账号到期探针——已恢复", key=EXPIRY_PROBE_UNKNOWN_KEY)
            try:
                send_alert(recovery_probe)
                state["expiryProbeUnknownAlerted"] = False
                print("[synth] 探针 unknown 恢复通知已投递")
            except Exception as send_error:
                # 投递失败不清告警状态——下轮重发，否则告警永远开着没人知道已恢复。
                print(f"::warning::探针恢复通知投递失败（状态保留，下轮重试）：{type(send_error).__name__}")
        save_state(state)
    remaining_days = (expiry_dt - dt.datetime.now(dt.timezone.utc)).total_seconds() / 86400
    if remaining_days < ACCOUNT_RENEW_THRESHOLD_DAYS:
        renewed_expires, renew_error = renew_account_expiry(email)
        if renewed_expires:
            try:
                renewed_dt = dt.datetime.fromisoformat(renewed_expires.replace("Z", "+00:00"))
                expires_at = renewed_expires
                expiry_dt = renewed_dt
                remaining_days = (expiry_dt - dt.datetime.now(dt.timezone.utc)).total_seconds() / 86400
                print(f"[synth] 监控账号已自动续期到 {expires_at}（剩余 {remaining_days:.1f} 天）")
            except ValueError:
                print("::warning::监控账号自动续期返回坏日期；按原到期时间告警")
        else:
            print(f"::warning::监控账号自动续期失败（{enum_reason(renew_error or 'renew-failed')}）；按原到期时间告警")
    else:
        print(f"[synth] 监控账号到期 {expires_at}（剩余 {remaining_days:.1f} 天）")
    alerted_for = state.get("accountExpiryAlertedFor")
    if remaining_days < ACCOUNT_EXPIRY_THRESHOLD_DAYS:
        if alerted_for == expires_at:
            return  # 同一到期时刻已报过，不重复开单
        alert = build_alert(
            state,
            title="合成监控账号即将到期",
            key=ACCOUNT_EXPIRY_KEY,
        )
        alert["detail"].update({
            "account": email.split("@")[0] + "@***",
            "expiresAt": expires_at,
            "remainingDays": round(remaining_days, 1),
            "thresholdDays": ACCOUNT_EXPIRY_THRESHOLD_DAYS,
            "action": "检查受保护夹具配置与 origin helper；必要时用 ck-test-kit test_kit_renew 手动续期",
        })
        try:
            send_alert(alert)
            state["accountExpiryAlertedFor"] = expires_at
            save_state(state)
            print(f"[synth] 账号到期告警已投递：key={ACCOUNT_EXPIRY_KEY}")
        except Exception as send_error:
            print(f"::error::账号到期告警投递失败（下轮重试）：{type(send_error).__name__}")
    elif alerted_for is not None and alerted_for != expires_at:
        # 到期时刻顺延——上次预警的窗口已解除，发恢复并重置。
        recovery = build_alert(state, title="合成监控账号即将到期——已恢复", key=ACCOUNT_EXPIRY_KEY)
        recovery["detail"].update({"expiresAt": expires_at, "remainingDays": round(remaining_days, 1)})
        try:
            send_alert(recovery)
            print("[synth] 账号到期恢复通知已投递")
        except Exception as send_error:
            # 投递失败不清去重状态——否则下轮把同一窗口当新事件重开单/或状态错乱。
            print(f"::warning::账号到期恢复通知投递失败（状态保留，下轮重试）：{type(send_error).__name__}")
            return
        state["accountExpiryAlertedFor"] = None
        save_state(state)


def fetch_prod_qa_runs() -> list[dict]:
    """主线上手动触发的验收运行，新的在前。公开仓库可匿名读，不需要令牌。"""
    repo = os.environ.get("GITHUB_REPOSITORY", "MainListActivity/surreal_ck")
    url = (f"https://api.github.com/repos/{repo}/actions/workflows/prod-qa.yml/runs"
           "?branch=main&event=workflow_dispatch&per_page=50")
    request = urllib.request.Request(url, headers={
        "Accept": "application/vnd.github+json", "User-Agent": "sck-synth-monitor"})
    with urllib.request.urlopen(request, timeout=20) as response:
        return json.load(response)["workflow_runs"]


def prod_qa_problem(runs: list[dict], now: dt.datetime) -> str | None:
    def at(run: dict, field: str) -> dt.datetime:
        return dt.datetime.fromisoformat(run[field].replace("Z", "+00:00"))

    # 重跑旧运行会改 run_started_at 而不改 created_at，按前者排序和计时。
    runs = sorted(runs, key=lambda run: at(run, "run_started_at"), reverse=True)
    done = [run for run in runs if run["status"] == "completed"]
    if any(run["status"] != "completed" and now - at(run, "run_started_at") > PROD_QA_STUCK for run in runs):
        return "stuck"
    if done and done[0]["conclusion"] != "success":
        return "failed"
    if not done or now - at(done[0], "run_started_at") > PROD_QA_STALE:
        return "stale"
    return None


def check_prod_qa(state: dict) -> None:
    """代报线上验收的失败、挂起和长期未跑；自身出错不影响合成监控。"""
    try:
        problem = prod_qa_problem(fetch_prod_qa_runs(), dt.datetime.now(dt.timezone.utc))
        state["prodQaUnknown"] = 0
    except Exception as error:
        state["prodQaUnknown"] = min(PROD_QA_UNKNOWN_THRESHOLD, int(state.get("prodQaUnknown") or 0) + 1)
        print(f"::warning::线上验收状态查询失败（连续 {state['prodQaUnknown']} 轮）：{type(error).__name__}")
        if state["prodQaUnknown"] < PROD_QA_UNKNOWN_THRESHOLD:
            save_state(state)
            return
        problem = "unknown"
    alerted = state.get("prodQaAlerted")
    print(f"[synth] 线上验收：{PROD_QA_TITLES[problem] if problem else '正常'}")
    if problem != alerted:
        title = PROD_QA_TITLES[problem] if problem else f"{PROD_QA_TITLES[alerted]}——已恢复"
        alert = build_alert(state, title=title, key=PROD_QA_KEY)
        alert["detail"] = {"environment": "production"}
        try:
            send_alert(alert)
            state["prodQaAlerted"] = problem
            print(f"[synth] 线上验收告警已投递：key={PROD_QA_KEY}")
        except Exception as error:
            print(f"::error::线上验收告警投递失败（下轮重发）：{type(error).__name__}")
    save_state(state)


def validate_alert_path() -> int:
    alert = build_alert({"consecutiveFailures": THRESHOLD}, title=f"[演练] {failure_title()}", key=DRILL_INCIDENT_KEY)
    try:
        send_alert(alert)
    except Exception as error:
        print(f"::error::演练告警投递失败：{type(error).__name__} {error}")
        return 1
    print(f"[演练] 告警已投递：key={DRILL_INCIDENT_KEY} source={ALERT_SOURCE} at={alert['occurred_at']}")
    return 0


def drill_failure_round() -> int:
    """[演练] 一轮合成失败：与真实失败走同一状态机代码路径（计数、开单、重发），
    只是不跑 playwright。连续两次 dispatch 即可实证跨轮状态保存——
    第二次应开出 ops_alert（标题 [演练]）。恢复通知由下一轮真实 pass 自然触发，
    同样作为证据。state 与真实监控共用一份——这正是演练的目的。
    """
    state = load_state()
    state["consecutiveFailures"] += 1
    print(f"[演练] 记一轮失败（连续第 {state['consecutiveFailures']} 次）")
    if state["consecutiveFailures"] >= THRESHOLD:
        if not state["incidentOpen"]:
            state["incidentOpen"] = True
            state["incidentStartedAt"] = iso_now()
            state["incidentDelivered"] = False
        if not state["incidentDelivered"]:
            alert = build_alert(state, title=f"[演练] {failure_title()}", key=DRILL_INCIDENT_KEY)
            try:
                send_alert(alert)
                state["incidentDelivered"] = True
                print(f"[演练] 告警已投递：key={DRILL_INCIDENT_KEY} title={alert['title']}")
            except Exception as error:
                print(f"::error::[演练] 告警投递失败（下轮重发）：{type(error).__name__} {error}")
    else:
        print(f"[演练] 未达阈值 {THRESHOLD}——本轮不告警，状态已保存待下一轮累计")
    save_state(state)
    print(f"[演练] state 已写入：consecutiveFailures={state['consecutiveFailures']} incidentOpen={state['incidentOpen']}")
    return 0


def portal_expiry() -> int:
    """独立于巡检账号状态机，只维护申报验收账号。"""
    email = os.environ.get("QA_PORTAL_EMAIL", "").strip().lower()
    if not email.startswith("qa-portal-") or not email.endswith("@qa.maplayer.top"):
        print("::error::portal expiry: invalid fixture")
        return 1

    def remaining(raw: str | None) -> float:
        if not raw:
            raise ValueError()
        expiry = dt.datetime.fromisoformat(raw.replace("Z", "+00:00"))
        if expiry.tzinfo is None:
            raise ValueError()
        return (expiry - dt.datetime.now(dt.timezone.utc)).total_seconds() / 86400

    stage = "probe"
    try:
        days = remaining(probe_account_expiry(email)[0])
        if days < ACCOUNT_RENEW_THRESHOLD_DAYS:
            stage = "renew"
            if remaining(renew_account_expiry(email)[0]) < 29:
                raise ValueError()
            stage = "readback"
            days = remaining(probe_account_expiry(email)[0])
            if days < 29:
                raise ValueError()
    except (ValueError, TypeError, OverflowError):
        print(f"::error::portal expiry: {stage} failed")
        return 1
    print(f"portal expiry: {stage} verified, remaining days={days:.1f}")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--validate-alert-path", action="store_true", help="立即发送一次 [演练] 告警验证链路，不触碰状态机")
    parser.add_argument("--mark-not-enabled", action="store_true", help="凭据未配置时记未启用天数并按需告警")
    parser.add_argument("--scrub-only", action="store_true", help="只对 test-results 做凭证清洗后退出（prod-qa 等外部调用）")
    parser.add_argument("--stage-verify", metavar="DEST", help="白名单 staging + 清洗 + 脱敏验证，验证失败返回非零")
    parser.add_argument("--drill-fail", action="store_true", help="[演练] 不跑流程直接记一轮失败走真实状态机——验证跨轮状态保存与连续失败告警")
    parser.add_argument("--scrub-log", metavar="FILE", help="清洗单个日志文件（就地字节替换，公开仓库日志不外泄凭证）")
    parser.add_argument("--portal-expiry", action="store_true")
    args = parser.parse_args()
    if args.portal_expiry:
        status = portal_expiry()
        if status:
            try:
                alert = build_alert({"consecutiveFailures": 1}, title="申报验收账号到期核对失败",
                                    key="prod-qa:portal-expiry")
                alert["detail"]["threshold"] = 1
                send_alert(alert)
            except Exception:
                print("::error::portal expiry: company alert delivery failed")
        return status
    if args.validate_alert_path:
        return validate_alert_path()
    if args.mark_not_enabled:
        check_prod_qa(load_state())
        return mark_not_enabled()
    if args.scrub_only:
        scrub_artifacts(Path("web"))
        return 0
    if args.scrub_log:
        target = Path(args.scrub_log)
        if not target.exists():
            print(f"[scrub-log] {target} 不存在——无需清洗")
            return 0
        needles = build_needles(collect_cred_bases())
        raw = target.read_bytes()
        new = raw
        for needle in needles:
            new = new.replace(needle, b"***")
        if new != raw:
            target.write_bytes(new)
            print("[scrub-log] 日志含凭证片段已抹除")
        return 0
    if args.stage_verify:
        return stage_verify_artifacts(Path("web"), Path(args.stage_verify))
    if args.drill_fail:
        return drill_failure_round()

    # 账号到期预警独立于监控成败运行（ drill/未启用路径不覆盖——它们不是真实监控轮）。
    state_for_expiry = load_state()
    check_account_expiry(state_for_expiry)
    check_prod_qa(load_state())

    web_dir = Path("web")
    if not (web_dir / "node_modules").exists():
        print("::error::web/node_modules 不存在——workflow 应先 pnpm install")
        return 1

    Path(SUMMARY_FILE).unlink(missing_ok=True)
    outcomes: dict[str, str] = {}
    for locale in ("zh", "en"):
        try:
            ok, outcome = run_playwright(locale, web_dir)
        except subprocess.TimeoutExpired:
            ok, outcome = False, "fail"
            print(f"::error::{locale} 合成流程超时（420s 驱动上限）")
        outcomes[locale] = outcome
        print(f"[synth] {locale}: {outcome}")

    # 上传 artifact 前抹除凭证原文（无论成败；error-context 快照会带 input 当前值）。
    scrub_artifacts(web_dir)

    state = load_state()

    if all(o == "skip" for o in outcomes.values()):
        print("[synth] 凭据未配置，两轮均 skip——转未启用跟踪")
        return mark_not_enabled()

    # 跑到这里说明凭据已配置（至少一轮真实执行）：清除未启用计数。
    clear_not_enabled(state)

    passed = all(o == "pass" for o in outcomes.values())
    partial_skip = any(o == "skip" for o in outcomes.values()) and not passed and all(o in ("pass", "skip") for o in outcomes.values())

    if passed or partial_skip:
        # pass 或（部分 skip 但无失败）视为链路健康——skip 只发生在凭据缺失而那时不会跑到这。
        if state["incidentOpen"]:
            recovery = build_alert(state, title=f"{failure_title()}——已恢复")
            try:
                send_alert(recovery)
                print("[synth] 恢复通知已投递")
            except Exception as error:
                print(f"::warning::恢复通知投递失败（下轮重发）：{type(error).__name__}")
                save_state(state)
                return 0
        state.update({"consecutiveFailures": 0, "incidentOpen": False, "incidentDelivered": False, "incidentStartedAt": None})
        save_state(state)
        print("[synth] 两轮全绿，状态归零")
        return 0

    # 失败路径
    state["consecutiveFailures"] += 1
    print(f"[synth] 本轮失败（连续第 {state['consecutiveFailures']} 次）")

    exit_code = 1
    if state["consecutiveFailures"] >= THRESHOLD:
        if not state["incidentOpen"]:
            state["incidentOpen"] = True
            state["incidentStartedAt"] = iso_now()
            state["incidentDelivered"] = False
        if not state["incidentDelivered"]:
            alert = build_alert(state, title=failure_title())
            try:
                send_alert(alert)
                state["incidentDelivered"] = True
                print(f"[synth] 告警已投递：key={INCIDENT_KEY} title={alert['title']}")
            except Exception as error:
                # 投递失败：incidentDelivered 保持 false，下轮重发（重发语义）。
                print(f"::error::告警投递失败（下轮重发）：{type(error).__name__} {error}")

    save_state(state)
    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
