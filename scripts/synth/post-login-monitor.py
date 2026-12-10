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
NOT_ENABLED_KEY = "post-login-synth:not-enabled"
NOT_ENABLED_THRESHOLD = 2  # 连续 2 个调度日未启用即告警（监控没跑不能静默）
STATE_DIR = Path(".synth-state")
STATE_FILE = STATE_DIR / "state.json"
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
        return {"consecutiveFailures": 0, "incidentOpen": False, "incidentDelivered": False, "incidentStartedAt": None, "consecutiveNotEnabled": 0, "notEnabledAlerted": False}
    return {
        "consecutiveFailures": int(raw.get("consecutiveFailures") or 0),
        "incidentOpen": raw.get("incidentOpen") is True,
        "incidentDelivered": raw.get("incidentDelivered") is True,
        "incidentStartedAt": raw.get("incidentStartedAt") if isinstance(raw.get("incidentStartedAt"), str) else None,
        "consecutiveNotEnabled": int(raw.get("consecutiveNotEnabled") or 0),
        "notEnabledAlerted": raw.get("notEnabledAlerted") is True,
    }


def save_state(state: dict) -> None:
    STATE_DIR.mkdir(exist_ok=True)
    STATE_FILE.write_text(json.dumps(state, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def send_alert(alert: dict) -> None:
    production_probe.send_company_ops_alert(alert, {}, local=False)


def build_alert(state: dict, *, title: str) -> dict:
    return {
        "key": INCIDENT_KEY,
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
    needles: list[bytes] = []
    for base in bases:
        for variant in {base, html_escape(base), url_quote(base)}:
            encoded = variant.encode("utf-8")
            for end in range(4, len(encoded) + 1):
                prefix = encoded[:end]
                if prefix not in needles:
                    needles.append(prefix)
    needles.sort(key=len, reverse=True)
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


def validate_alert_path() -> int:
    alert = build_alert({"consecutiveFailures": THRESHOLD}, title=f"[演练] {failure_title()}")
    try:
        send_alert(alert)
    except Exception as error:
        print(f"::error::演练告警投递失败：{type(error).__name__} {error}")
        return 1
    print(f"[演练] 告警已投递：key={INCIDENT_KEY} source={ALERT_SOURCE} at={alert['occurred_at']}")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--validate-alert-path", action="store_true", help="立即发送一次 [演练] 告警验证链路，不触碰状态机")
    parser.add_argument("--mark-not-enabled", action="store_true", help="凭据未配置时记未启用天数并按需告警")
    parser.add_argument("--scrub-only", action="store_true", help="只对 test-results 做凭证清洗后退出（prod-qa 等外部调用）")
    args = parser.parse_args()
    if args.validate_alert_path:
        return validate_alert_path()
    if args.mark_not_enabled:
        return mark_not_enabled()
    if args.scrub_only:
        scrub_artifacts(Path("web"))
        return 0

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
