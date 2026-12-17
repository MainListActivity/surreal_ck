#!/usr/bin/env python3
"""生产外部拨测：公开 HTTP 面、静态资源与 SurrealDB WSS 握手。

只使用 Python 标准库，供 GitHub Actions schedule 在 GitHub 控制面之外观察生产。
告警复用 scripts/deploy/ops-alert/sck-ops-alert.py 的公司 ops_alert 出口；
脚本不把 URL、令牌或告警密钥写入日志。
"""

from __future__ import annotations

import argparse
import concurrent.futures
import base64
import datetime as dt
import hashlib
import importlib.machinery
import importlib.util
import json
import os
from pathlib import Path
import re
import socket
import ssl
import subprocess
import sys
import time
from dataclasses import dataclass
from typing import Any, Callable, Mapping
import urllib.error
import urllib.parse
import urllib.request

USER_AGENT = "sck-production-probe/1.0"
DEFAULT_APP_BASE_URL = "https://l.maplayer.top"
DEFAULT_MARKETING_BASE_URL = "https://www.maplayer.top"
DEFAULT_SURREAL_WS_URL = "wss://data.maplayer.top/rpc"
DEFAULT_IDP_BASE_URL = "https://o.maplayer.top/t/ck"
ALERT_SOURCE = "surreal-ck-host"
INCIDENT_KEY = "production-external-probe:public-surface"
# 公开契约回归与可用性故障是不同事件类别：用独立 incident key 与告警文案区分，
# 状态机（连续失败阈值、恢复通知）完全复用。
CONTRACT_INCIDENT_KEY = "production-external-probe:public-contract"
# 契约检查每 30 分钟一轮（主机/GitHub 兜底 timer 每 15 分钟一次，每第 2 个 tick 附带执行）。
# 理由：契约只随发布变化，发布窗口已被 deploy lock 抑制；稀疏频率压低空闲请求，
# 同时避免把契约噪声混进可用性信号。
CONTRACT_INTERVAL_SECONDS = 30 * 60
CLAIMS_TEMPLATE_NAMES = ("creditor-roster.xlsx", "enterprise-ledger.xlsx")
TEST_ALERT_KEY_PREFIX = "production-external-probe:alert-path-test"
STATE_VERSION = 1
MAX_BODY_BYTES = 512 * 1024
HTTP_TIMEOUT_SECONDS = 8.0
WSS_TIMEOUT_SECONDS = 8.0
GITHUB_API_TIMEOUT_SECONDS = 5.0
DEPLOY_WORKFLOW = "deploy-production.yml"
LOCAL_ALERT_SENDER_PATH = "/usr/local/sbin/sck-ops-alert"
WEBSOCKET_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
RUN_ID_PATTERN = re.compile(r"^[0-9]{1,20}$")
DEPLOYMENT_ID_PATTERN = re.compile(r"^[0-9]+-[0-9]+$")
SHA_PATTERN = re.compile(r"^[0-9a-f]{40}$")
ASSET_PATH_PATTERN = re.compile(r"""["'](/assets/[^"'?#\s]+\.(?:js|css))["']""", re.IGNORECASE)


@dataclass(frozen=True)
class FetchResponse:
    status: int
    headers: Mapping[str, str]
    body: bytes
    url: str
    header_counts: Mapping[str, int] | None = None


@dataclass(frozen=True)
class CheckResult:
    name: str
    ok: bool
    latency_ms: int
    error: str | None = None


@dataclass(frozen=True)
class ProbeTargets:
    app_base_url: str = DEFAULT_APP_BASE_URL
    marketing_base_url: str = DEFAULT_MARKETING_BASE_URL
    surreal_ws_url: str = DEFAULT_SURREAL_WS_URL


class ProbeError(RuntimeError):
    pass


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args: Any, **kwargs: Any) -> None:
        return None


def utcnow() -> dt.datetime:
    return dt.datetime.now(dt.timezone.utc)


def iso_now(now: dt.datetime) -> str:
    return now.isoformat(timespec="seconds").replace("+00:00", "Z")


def truncate(text: str, limit: int = 300) -> str:
    return text if len(text) <= limit else f"{text[:limit - 1]}…"


def network_error_reason(error: BaseException) -> str:
    reason = getattr(error, "reason", None)
    if reason:
        return truncate(str(reason), 120)
    strerror = getattr(error, "strerror", None)
    if strerror:
        return truncate(str(strerror), 120)
    return type(error).__name__


def header_counts(message: Any) -> dict[str, int]:
    """同名头出现次数（小写归一）——dict(items()) 会折叠重复，重复检测必须走原始列表。"""
    counts: dict[str, int] = {}
    if message is None:
        return counts
    for key, _value in message.items():
        counts[key.lower()] = counts.get(key.lower(), 0) + 1
    return counts


def fetch(url: str, timeout: float = HTTP_TIMEOUT_SECONDS, accept: str = "*/*") -> FetchResponse:
    request = urllib.request.Request(url, headers={
        "User-Agent": USER_AGENT,
        "Accept": accept,
    })
    try:
        opener = urllib.request.build_opener(NoRedirect)
        with opener.open(request, timeout=timeout) as response:
            return FetchResponse(
                status=response.status,
                headers=dict(response.headers.items()),
                body=response.read(MAX_BODY_BYTES + 1),
                url=response.url,
                header_counts=header_counts(response.headers),
            )
    except urllib.error.HTTPError as error:
        body = error.read(MAX_BODY_BYTES + 1)
        return FetchResponse(
            status=error.code,
            headers=dict(error.headers.items()) if error.headers else {},
            body=body,
            url=error.url or url,
            header_counts=header_counts(error.headers),
        )
    except (OSError, urllib.error.URLError, TimeoutError) as error:
        raise ProbeError(network_error_reason(error)) from error


def require_200(response: FetchResponse, label: str) -> None:
    if response.status != 200:
        raise ProbeError(f"{label} HTTP {response.status}")
    if len(response.body) > MAX_BODY_BYTES:
        raise ProbeError(f"{label} 响应超过 {MAX_BODY_BYTES} 字节")


def decode_text(response: FetchResponse) -> str:
    return response.body.decode("utf-8", "strict")


def validate_health_payload(payload: Any) -> None:
    if not isinstance(payload, dict):
        raise ProbeError("/health 不是 JSON object")
    # D42 后 featuresOff 不再置 degraded；degraded 只剩数据面异常或真实配置缺陷。
    # 外部拨测因此恢复严格语义：degraded 必须告警，避免漏报真实降级。
    # 唯一过渡例外是 D42 前版本：它不能区分 typesafe 主动关闭与配置缺陷；生产已按 ADR
    # 主动关闭 ai-decision-model。只有旧响应形状且功能列表精确等于该一项时才接受，
    # 任一附加/未知降级仍失败。
    config = payload.get("config")
    legacy_ai_decision_only = (
        payload.get("status") == "degraded"
        and isinstance(config, dict)
        and config.get("ok") is False
        and config.get("featuresMisconfigured") == ["ai-decision-model"]
        and "featuresOff" not in config
    )
    if payload.get("status") != "ok" and not legacy_ai_decision_only:
        raise ProbeError(f"/health status={payload.get('status')!r}")
    if payload.get("surrealdb") != "up":
        raise ProbeError(f"/health surrealdb={payload.get('surrealdb')!r}")
    quota = payload.get("quotaWorker")
    if not isinstance(quota, dict) or quota.get("ok") is not True:
        raise ProbeError("/health quotaWorker 不健康")
    if config is not None:
        misconfigured = config.get("featuresMisconfigured") if isinstance(config, dict) else None
        # featuresOff 是 D42 新增字段；允许旧版本缺失，存在时必须为数组。
        features_off = config.get("featuresOff", []) if isinstance(config, dict) else None
        if (not isinstance(config, dict) or not isinstance(config.get("ok"), bool)
                or not isinstance(misconfigured, list) or not isinstance(features_off, list)):
            raise ProbeError("/health config 结构无效")


def validate_runtime_payload(payload: Any) -> None:
    if not isinstance(payload, dict):
        raise ProbeError("runtime-version 不是 JSON object")
    sha = payload.get("sha")
    deployment = payload.get("deploymentId")
    if not isinstance(sha, str) or not SHA_PATTERN.fullmatch(sha):
        raise ProbeError("runtime-version sha 无效")
    if not isinstance(deployment, str) or not DEPLOYMENT_ID_PATTERN.fullmatch(deployment):
        raise ProbeError("runtime-version deploymentId 无效")


def validate_marketing_html(body: str, canonical_url: str) -> None:
    if "<html" not in body[:2_000].lower():
        raise ProbeError("营销页不是 HTML")
    escaped = re.escape(canonical_url)
    canonical_pattern = re.compile(
        rf"<link\b(?=[^>]*\brel=[\"']canonical[\"'])(?=[^>]*\bhref=[\"']{escaped}[\"'])[^>]*>",
        re.IGNORECASE,
    )
    if not canonical_pattern.search(body):
        raise ProbeError("营销页 canonical 缺失或不匹配")
    if not re.search(r"<title(?:\s[^>]*)?>", body, re.IGNORECASE):
        raise ProbeError("营销页 title 缺失")


def extract_asset_path(html: str) -> str:
    matches = ASSET_PATH_PATTERN.findall(html)
    if not matches:
        raise ProbeError("应用 HTML 未引用 /assets 资源")
    for path in matches:
        if path.endswith(".js"):
            return path
    return matches[0]


def check_json_endpoint(name: str, url: str, validator: Callable[[Any], None]) -> CheckResult:
    started = time.monotonic()
    try:
        response = fetch(url, accept="application/json")
        require_200(response, name)
        payload = json.loads(decode_text(response))
        validator(payload)
    except (ProbeError, UnicodeDecodeError, json.JSONDecodeError) as error:
        return CheckResult(name, False, elapsed_ms(started), truncate(str(error)))
    return CheckResult(name, True, elapsed_ms(started))


def check_marketing_page(name: str, base_url: str, path: str, canonical_path: str) -> CheckResult:
    started = time.monotonic()
    try:
        url = urllib.parse.urljoin(base_url.rstrip("/") + "/", path.lstrip("/"))
        response = fetch(url, accept="text/html")
        require_200(response, name)
        content_type = response.headers.get("Content-Type", response.headers.get("content-type", ""))
        if "text/html" not in content_type.lower():
            raise ProbeError(f"{name} Content-Type 不是 text/html")
        canonical_url = urllib.parse.urljoin(DEFAULT_MARKETING_BASE_URL, canonical_path)
        validate_marketing_html(decode_text(response), canonical_url)
    except (ProbeError, UnicodeDecodeError) as error:
        return CheckResult(name, False, elapsed_ms(started), truncate(str(error)))
    return CheckResult(name, True, elapsed_ms(started))


def check_app_asset(app_base_url: str) -> CheckResult:
    name = "app-asset"
    started = time.monotonic()
    try:
        base = app_base_url.rstrip("/") + "/"
        html_response = fetch(base, accept="text/html")
        require_200(html_response, "应用 HTML")
        asset_path = extract_asset_path(decode_text(html_response))
        asset_url = urllib.parse.urljoin(base, asset_path)
        asset_response = fetch(asset_url, accept="*/*")
        require_200(asset_response, "应用 /assets")
        if not asset_response.body:
            raise ProbeError("应用 /assets 资源为空")
    except (ProbeError, UnicodeDecodeError) as error:
        return CheckResult(name, False, elapsed_ms(started), truncate(str(error)))
    return CheckResult(name, True, elapsed_ms(started))


def check_login_entry(app_base_url: str) -> CheckResult:
    # Anonymous document only: no redirects, credentials, IdP request, or HTML in diagnostics.
    name = "app-login-entry"
    started = time.monotonic()
    try:
        response = fetch(join_url(app_base_url, "/auth/login"), accept="text/html")
    except (ProbeError, OSError) as error:
        detail = "timeout" if isinstance(error, TimeoutError) or isinstance(error.__cause__, TimeoutError) else "transport"
        return CheckResult(name, False, elapsed_ms(started), detail)
    ray = header_value(response.headers, "cf-ray")
    suffix = f" cf_ray={ray}" if re.fullmatch(r"[0-9a-f]{16,32}(?:-[A-Z]{3})?", ray) else ""
    if response.status != 200:
        return CheckResult(name, False, elapsed_ms(started), f"http_status={response.status}{suffix}")
    try:
        require_200(response, name)
        html = decode_text(response)
        mount = re.search(r"""<div\b[^>]*\sid=["']app["']""", html, re.I)
        entry = re.search(r"""<script\b[^>]*\ssrc=["']/assets/[^"'?#\s]+\.js["']""", html, re.I)
        if "text/html" not in header_value(response.headers, "content-type").lower() or not (mount and entry):
            raise ProbeError("invalid_document")
    except (ProbeError, UnicodeDecodeError):
        return CheckResult(name, False, elapsed_ms(started), f"invalid_document{suffix}")
    return CheckResult(name, True, elapsed_ms(started))


def websocket_accept(key: str) -> str:
    digest = hashlib.sha1((key + WEBSOCKET_GUID).encode("ascii")).digest()
    return base64.b64encode(digest).decode("ascii")


def websocket_handshake(url: str, timeout: float = WSS_TIMEOUT_SECONDS) -> Mapping[str, str]:
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme != "wss" or not parsed.hostname:
        raise ProbeError("SurrealDB 目标不是 wss URL")
    port = parsed.port or 443
    path = parsed.path or "/"
    if parsed.query:
        path += "?" + parsed.query
    key = base64.b64encode(os.urandom(16)).decode("ascii")
    request = (
        f"GET {path} HTTP/1.1\r\n"
        f"Host: {parsed.hostname}\r\n"
        "Upgrade: websocket\r\n"
        "Connection: Upgrade\r\n"
        # fork 服务端对无 sec-websocket-protocol 的升级连打三条 deprecation warn；
        # 本拨测只验证握手，声明 cbor 与真实客户端一致，不改变探测语义。
        "Sec-WebSocket-Protocol: cbor\r\n"
        f"Sec-WebSocket-Key: {key}\r\n"
        "Sec-WebSocket-Version: 13\r\n"
        f"User-Agent: {USER_AGENT}\r\n"
        "\r\n"
    ).encode("ascii")
    context = ssl.create_default_context()
    try:
        with socket.create_connection((parsed.hostname, port), timeout=timeout) as tcp:
            with context.wrap_socket(tcp, server_hostname=parsed.hostname) as tls:
                tls.settimeout(timeout)
                tls.sendall(request)
                raw = b""
                while b"\r\n\r\n" not in raw and len(raw) <= 16_384:
                    chunk = tls.recv(4_096)
                    if not chunk:
                        break
                    raw += chunk
    except (OSError, ssl.SSLError, TimeoutError) as error:
        raise ProbeError(network_error_reason(error)) from error
    head, separator, _ = raw.partition(b"\r\n\r\n")
    if not separator:
        raise ProbeError("WSS 握手未返回完整 HTTP 头")
    lines = head.decode("iso-8859-1", "replace").split("\r\n")
    if not lines or not lines[0].startswith("HTTP/") or " 101" not in lines[0]:
        raise ProbeError(f"WSS 握手状态异常：{lines[0] if lines else '空响应'}")
    headers: dict[str, str] = {}
    for line in lines[1:]:
        name, separator, value = line.partition(":")
        if separator:
            headers[name.strip().lower()] = value.strip()
    if headers.get("sec-websocket-accept") != websocket_accept(key):
        raise ProbeError("WSS Sec-WebSocket-Accept 不匹配")
    return headers


def check_wss(url: str) -> CheckResult:
    name = "surreal-wss"
    started = time.monotonic()
    try:
        websocket_handshake(url)
    except ProbeError as error:
        return CheckResult(name, False, elapsed_ms(started), truncate(str(error)))
    return CheckResult(name, True, elapsed_ms(started))


def elapsed_ms(started: float) -> int:
    return int((time.monotonic() - started) * 1_000)


def header_value(headers: Mapping[str, str], name: str) -> str:
    lowered = name.lower()
    for key, value in headers.items():
        if key.lower() == lowered:
            return value
    return ""


def join_url(base_url: str, path: str) -> str:
    return urllib.parse.urljoin(base_url.rstrip("/") + "/", path.lstrip("/"))


def contract_check(name: str, verify: Callable[[], None]) -> CheckResult:
    started = time.monotonic()
    try:
        verify()
    except (ProbeError, UnicodeDecodeError, json.JSONDecodeError) as error:
        return CheckResult(name, False, elapsed_ms(started), truncate(str(error)))
    return CheckResult(name, True, elapsed_ms(started))


def check_ops_mcp_auth(app_base_url: str) -> CheckResult:
    def verify() -> None:
        response = fetch(join_url(app_base_url, "api/ops/mcp"))
        if response.status != 401:
            raise ProbeError(f"/api/ops/mcp 无 token HTTP {response.status}，期望 401")
        challenge = header_value(response.headers, "www-authenticate")
        metadata_url = join_url(app_base_url, "api/ops/.well-known/oauth-protected-resource")
        if f'resource_metadata="{metadata_url}"' not in challenge:
            raise ProbeError("/api/ops/mcp WWW-Authenticate 缺少 resource_metadata")
    return contract_check("contract-ops-mcp-auth", verify)


def check_ops_protected_resource(app_base_url: str, idp_base_url: str) -> CheckResult:
    def verify() -> None:
        url = join_url(app_base_url, "api/ops/.well-known/oauth-protected-resource")
        response = fetch(url, accept="application/json")
        require_200(response, "oauth-protected-resource")
        payload = json.loads(decode_text(response))
        if not isinstance(payload, dict):
            raise ProbeError("oauth-protected-resource 不是 JSON object")
        if payload.get("resource") != join_url(app_base_url, "api/ops/mcp"):
            raise ProbeError("oauth-protected-resource resource 不匹配")
        servers = payload.get("authorization_servers")
        if not isinstance(servers, list) or idp_base_url not in servers:
            raise ProbeError("oauth-protected-resource authorization_servers 缺少 IdP issuer")
        scopes = payload.get("scopes_supported")
        if not isinstance(scopes, list) or not scopes:
            raise ProbeError("oauth-protected-resource scopes_supported 为空")
    return contract_check("contract-ops-protected-resource", verify)


def check_idp_metadata(idp_base_url: str) -> CheckResult:
    def verify() -> None:
        url = idp_base_url.rstrip("/") + "/.well-known/oauth-authorization-server"
        response = fetch(url, accept="application/json")
        require_200(response, "oauth-authorization-server")
        payload = json.loads(decode_text(response))
        if not isinstance(payload, dict):
            raise ProbeError("oauth-authorization-server 不是 JSON object")
        if payload.get("issuer") != idp_base_url.rstrip("/"):
            raise ProbeError(f"IdP issuer 不匹配：{payload.get('issuer')!r}")
        methods = payload.get("code_challenge_methods_supported")
        if not isinstance(methods, list) or "S256" not in methods:
            raise ProbeError("IdP 未声明 PKCE S256")
    return contract_check("contract-idp-metadata", verify)


def check_content_contract_auth(app_base_url: str) -> CheckResult:
    def verify() -> None:
        response = fetch(join_url(app_base_url, "api/content/contract"))
        if response.status != 401:
            raise ProbeError(f"/api/content/contract 无 token HTTP {response.status}，期望 401")
    return contract_check("contract-content-contract-auth", verify)


def check_claims_portal_oracle(app_base_url: str) -> CheckResult:
    # 反枚举契约：不存在的工作区 slug 与无效 token 必须返回不可区分的
    # 200 + tokenStatus=invalid（service 设计使然，故意不返回 404，避免泄露
    # 工作区是否存在）。任一侧变成 404/4xx/5xx 或可区分即视为契约回归。
    def verify() -> None:
        slug = "probe-nonexistent-" + hashlib.sha256(os.urandom(16)).hexdigest()[:16]
        url = join_url(app_base_url, f"api/claims-portal/{slug}/probe-invalid-token/status")
        response = fetch(url, accept="application/json")
        if response.status != 200:
            raise ProbeError(f"claims-portal status HTTP {response.status}，期望 200（反枚举）")
        payload = json.loads(decode_text(response))
        if not isinstance(payload, dict) or payload.get("ok") is not True:
            raise ProbeError("claims-portal status 响应结构异常")
        if payload.get("tokenStatus") != "invalid":
            raise ProbeError(f"claims-portal tokenStatus={payload.get('tokenStatus')!r}，期望 invalid")
    return contract_check("contract-claims-portal-oracle", verify)


def check_claims_template_xlsx(app_base_url: str, repo_root: Path, template_name: str) -> CheckResult:
    name = f"contract-claims-template-{template_name.removesuffix('.xlsx')}"
    def verify() -> None:
        local_path = repo_root / "web" / "public" / "claims-reconciliation" / template_name
        try:
            local_bytes = local_path.read_bytes()
        except OSError as error:
            raise ProbeError(f"仓库模板 {template_name} 不可读：{type(error).__name__}") from error
        expected = hashlib.sha256(local_bytes).hexdigest()
        response = fetch(join_url(app_base_url, f"claims-reconciliation/{template_name}"), accept="application/octet-stream")
        require_200(response, f"claims 模板 {template_name}")
        actual = hashlib.sha256(response.body).hexdigest()
        if actual != expected:
            raise ProbeError(f"{template_name} sha256 与仓库文件不一致")
    return contract_check(name, verify)


def check_meeting_guest_auth(app_base_url: str) -> CheckResult:
    def verify() -> None:
        response = fetch(join_url(app_base_url, "api/meeting/roster/session"), accept="application/json")
        if response.status not in (401, 403):
            raise ProbeError(f"/api/meeting/roster/session 未授权 HTTP {response.status}，期望 401/403")
    return contract_check("contract-meeting-guest-auth", verify)


def check_security_headers(app_base_url: str) -> CheckResult:
    def verify() -> None:
        response = fetch(join_url(app_base_url, "health"))
        require_200(response, "安全头基线")
        hsts = header_value(response.headers, "strict-transport-security")
        match = re.search(r"max-age=(\d+)", hsts, re.IGNORECASE)
        if not match or int(match.group(1)) < 15_552_000:
            raise ProbeError("HSTS 缺失或 max-age 不足 180 天")
        csp = header_value(response.headers, "content-security-policy")
        csp_ro = header_value(response.headers, "content-security-policy-report-only")
        if not csp and not csp_ro:
            raise ProbeError("CSP 头缺失（含 report-only 变体）")
        acao = header_value(response.headers, "access-control-allow-origin")
        if acao.strip() == "*":
            raise ProbeError("默认响应带 Access-Control-Allow-Origin: *")
    return contract_check("contract-security-headers", verify)


def check_silent_callback_headers(app_base_url: str) -> CheckResult:
    """静默回调落地页安全头（#776）：Pages clean-URL 把 .html 308 到无扩展名，
    专用头必须跟着重定向链走到最终 200 断言——只看第一跳会漏掉真正带 code 的落地页。
    合成查询串（假 code/state）：验证链不丢串、最终响应带强制 CSP/no-referrer/no-store。"""

    CALLBACK_PATHS = {"/silent-callback.html", "/silent-callback"}
    app_origin = urllib.parse.urlsplit(app_base_url).netloc
    app_scheme = urllib.parse.urlsplit(app_base_url).scheme

    def assert_callback_url(candidate: str, hop: int) -> urllib.parse.SplitResult:
        """dot 口径：跟随前先校验同源 + 精确回调路径——链跳进任何其他路径
        （SPA 兜底、外域）都是续期链破损，不得继续跟随。"""
        parts = urllib.parse.urlsplit(candidate)
        if parts.scheme != app_scheme or parts.netloc != app_origin:
            raise ProbeError(f"第 {hop} 跳重定向离开应用源（{parts.scheme}://{parts.netloc}）")
        if parts.path not in CALLBACK_PATHS:
            raise ProbeError(f"第 {hop} 跳落到非回调路径 {parts.path!r}（疑似 SPA 兜底或异常跳转）")
        query = urllib.parse.parse_qs(parts.query)
        for param in ("code", "state"):
            values = query.get(param, [])
            if len(values) != 1:
                raise ProbeError(f"第 {hop} 跳 {param} 出现 {len(values)} 次（必须恰好一次）")
            if values[0] != "probe-synthetic":
                raise ProbeError(f"第 {hop} 跳 {param} 值被改写")
        return parts

    def parse_csp_sources(csp: str, directive: str) -> list[str]:
        """解析 CSP 指令的来源列表——只看指令名存在与否会放过空来源或错误来源。"""
        for chunk in csp.split(";"):
            tokens = chunk.strip().split()
            if tokens and tokens[0].lower() == directive:
                return tokens[1:]
        return []

    def verify() -> None:
        url = join_url(app_base_url, "silent-callback.html?code=probe-synthetic&state=probe-synthetic")
        assert_callback_url(url, 0)
        hops = 0
        while hops < 4:
            response = fetch(url, accept="text/html")
            if response.status in (301, 302, 303, 307, 308):
                location = header_value(response.headers, "location")
                if not location:
                    raise ProbeError(f"第 {hops + 1} 跳 {response.status} 缺 location")
                next_url = urllib.parse.urljoin(url, location)
                assert_callback_url(next_url, hops + 1)
                url = next_url
                hops += 1
                continue
            if response.status != 200:
                raise ProbeError(f"落地响应 HTTP {response.status}（经过 {hops} 跳）")
            break
        else:
            raise ProbeError("重定向链超过 4 跳")

        # 落地页必须是回调页本身而非 SPA 兜底——回调页是零依赖静态页，
        # 带 oidc-client postMessage 契约；SPA index 没有这段标记。
        body_text = response.body.decode("utf-8", "replace")
        if "oidc-client" not in body_text:
            raise ProbeError("最终 200 不是静默回调页（缺 oidc-client 契约标记，疑似 SPA 兜底）")

        csp = header_value(response.headers, "content-security-policy")
        csp_lower = csp.lower()
        default_src = parse_csp_sources(csp_lower, "default-src")
        if default_src != ["'none'"]:
            raise ProbeError(f"最终 200 强制 CSP default-src 来源应为 ['\'none\'']，实际 {default_src!r}")
        script_src = parse_csp_sources(csp_lower, "script-src")
        # script-src 必须无外部源（否则 beacon 可加载）——允许 'unsafe-inline'（页内契约脚本）
        # 与 'none'，禁止任何 host/scheme 来源。
        for source in script_src:
            if source not in ("'unsafe-inline'", "'none'", "'self'"):
                raise ProbeError(f"script-src 含外部来源 {source}（beacon 可注入）")
        if not script_src and default_src != ["'none'"]:
            raise ProbeError("script-src 缺省且 default-src 非 'none'")
        frame_ancestors = parse_csp_sources(csp_lower, "frame-ancestors")
        if not frame_ancestors:
            raise ProbeError("最终 200 强制 CSP 缺 frame-ancestors")
        for source in frame_ancestors:
            if source in ("*", "http:", "https:"):
                raise ProbeError(f"frame-ancestors 含通配来源 {source}")
        referrer = header_value(response.headers, "referrer-policy").lower()
        if referrer != "no-referrer":
            raise ProbeError(f"最终 200 Referrer-Policy 应为 no-referrer，实际 {referrer!r}")
        cache = header_value(response.headers, "cache-control").lower()
        if "no-store" not in cache:
            raise ProbeError(f"最终 200 Cache-Control 缺 no-store，实际 {cache!r}")
        if "no-transform" not in cache:
            raise ProbeError(f"最终 200 Cache-Control 缺 no-transform，实际 {cache!r}")
        # 同名头不得重复（/* 全站 strict-origin-when-cross-origin 必须被 ! 清除）——
        # 两条冲突的 Referrer-Policy 让浏览器取哪个取决于实现，等于没保护。
        counts = response.header_counts or {}
        if counts.get("referrer-policy", 0) > 1:
            raise ProbeError(f"最终 200 出现 {counts['referrer-policy']} 条 Referrer-Policy（互相冲突等于没保护）")

    return contract_check("contract-silent-callback-headers", verify)


def check_marketing_status(name: str, base_url: str, path: str) -> CheckResult:
    def verify() -> None:
        response = fetch(join_url(base_url, path), accept="text/html")
        require_200(response, name)
    return contract_check(name, verify)


def run_contract_checks(targets: ProbeTargets, repo_root: Path, idp_base_url: str) -> list[CheckResult]:
    """公开契约拨测：只用 GET，零副作用。营销英文站 canonical 在 /（/en/ 路由不存在）。

    并行执行：生产故障时每个检查最坏等待 HTTP_TIMEOUT_SECONDS，串行 11 项会超过
    主机 unit 的 90s TimeoutStartSec，导致拨测被杀、可用性告警反而发不出去。
    """
    app_base = targets.app_base_url
    thunks: list[Callable[[], CheckResult]] = [
        lambda: check_ops_mcp_auth(app_base),
        lambda: check_ops_protected_resource(app_base, idp_base_url),
        lambda: check_idp_metadata(idp_base_url),
        lambda: check_content_contract_auth(app_base),
        lambda: check_claims_portal_oracle(app_base),
        *[lambda template=template: check_claims_template_xlsx(app_base, repo_root, template) for template in CLAIMS_TEMPLATE_NAMES],
        lambda: check_meeting_guest_auth(app_base),
        lambda: check_security_headers(app_base),
        lambda: check_silent_callback_headers(app_base),
        lambda: check_marketing_status("contract-marketing-en", targets.marketing_base_url, "/"),
        lambda: check_marketing_status("contract-marketing-zh", targets.marketing_base_url, "/zh/"),
    ]
    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        return list(pool.map(lambda thunk: thunk(), thunks))


def initial_contract_state() -> dict[str, Any]:
    return {
        "consecutiveFailures": 0,
        "incidentOpen": False,
        "incidentStartedAt": None,
        "lastRunAt": None,
    }


def run_checks(targets: ProbeTargets) -> list[CheckResult]:
    app_base = targets.app_base_url.rstrip("/") + "/"
    return [
        check_json_endpoint("app-health", urllib.parse.urljoin(app_base, "health"), validate_health_payload),
        check_json_endpoint("runtime-version", urllib.parse.urljoin(app_base, "runtime-version.json"), validate_runtime_payload),
        check_marketing_page("marketing-home-en", targets.marketing_base_url, "/", "/"),
        check_marketing_page("marketing-home-zh", targets.marketing_base_url, "/zh/", "/zh/"),
        check_app_asset(targets.app_base_url),
        check_login_entry(targets.app_base_url),
        check_wss(targets.surreal_ws_url),
    ]


def initial_state() -> dict[str, Any]:
    return {
        "version": STATE_VERSION,
        "consecutiveFailures": 0,
        "incidentOpen": False,
        "incidentStartedAt": None,
        "contract": initial_contract_state(),
    }


def sanitize_contract_state(raw: Any) -> dict[str, Any]:
    contract = initial_contract_state()
    if not isinstance(raw, dict):
        return contract
    failures = raw.get("consecutiveFailures")
    if isinstance(failures, int) and failures >= 0:
        contract["consecutiveFailures"] = failures
    if raw.get("incidentOpen") is True:
        contract["incidentOpen"] = True
    for key in ("incidentStartedAt", "lastRunAt"):
        value = raw.get(key)
        if isinstance(value, str) and value:
            contract[key] = value
    return contract


def read_state(path: Path) -> dict[str, Any]:
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return initial_state()
    if not isinstance(payload, dict) or payload.get("version") != STATE_VERSION:
        return initial_state()
    state = initial_state()
    failures = payload.get("consecutiveFailures")
    if isinstance(failures, int) and failures >= 0:
        state["consecutiveFailures"] = failures
    if payload.get("incidentOpen") is True:
        state["incidentOpen"] = True
    started = payload.get("incidentStartedAt")
    if isinstance(started, str) and started:
        state["incidentStartedAt"] = started
    state["contract"] = sanitize_contract_state(payload.get("contract"))
    return state


def write_state(path: Path, state: Mapping[str, Any]) -> None:
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(state, ensure_ascii=False, sort_keys=True) + "\n", encoding="utf-8")
    temporary.replace(path)


REMOTE_ALERT_SENDER = r"""
import base64
import importlib.machinery
import importlib.util
import json
import sys
import urllib.error

ALERT_B64 = "__ALERT_B64__"
MODULE_PATH = "/usr/local/sbin/sck-ops-alert"


def safe_reason(error):
    if isinstance(error, urllib.error.HTTPError):
        return f"HTTP {error.code}"
    if isinstance(error, urllib.error.URLError):
        return str(error.reason)[:160]
    return str(error)[:160]


try:
    loader = importlib.machinery.SourceFileLoader("sck_ops_alert", MODULE_PATH)
    spec = importlib.util.spec_from_loader("sck_ops_alert", loader)
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    loader.exec_module(module)
    env = module.read_env(module.DEFAULT_ENV_FILE)
    company = module.company_config(env)
    if company is None:
        raise RuntimeError("missing-company-config")
    alert = json.loads(base64.b64decode(ALERT_B64).decode("utf-8"))
    module.send_company(company, alert)
except Exception as error:
    print(f"[probe-alert-send] failed: {safe_reason(error)}", file=sys.stderr)
    raise SystemExit(1)

print("[probe-alert-send] sent")
"""


def remote_alert_script(alert: Mapping[str, Any]) -> str:
    encoded = base64.b64encode(json.dumps(dict(alert), ensure_ascii=False, separators=(",", ":")).encode("utf-8")).decode("ascii")
    return REMOTE_ALERT_SENDER.replace("__ALERT_B64__", encoded)


def load_host_ops_alert_sender(module_path: str = LOCAL_ALERT_SENDER_PATH) -> Any:
    loader = importlib.machinery.SourceFileLoader("sck_ops_alert_host", module_path)
    spec = importlib.util.spec_from_loader("sck_ops_alert_host", loader)
    if spec is None:
        raise ProbeError("host ops alert sender 无法加载")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    loader.exec_module(module)
    return module


def send_local_company_ops_alert(alert: Mapping[str, Any]) -> None:
    # 主机 systemd timer 路径：与 #524 共用已安装的 sck-ops-alert 与 server.env。
    # 这里只把固定告警对象交给公司出口；URL、token 与 server.env 内容永远不写入 probe 日志。
    try:
        module = load_host_ops_alert_sender()
        sender_env = module.read_env(module.DEFAULT_ENV_FILE)
        company = module.company_config(sender_env)
        if company is None:
            raise RuntimeError("missing-company-config")
        module.send_company(company, dict(alert))
    except Exception as error:
        if isinstance(error, urllib.error.HTTPError):
            reason = f"HTTP {error.code}"
        elif isinstance(error, urllib.error.URLError):
            reason = str(error.reason)[:160]
        else:
            reason = str(error)[:160]
        raise ProbeError(f"公司 ops_alert 本机发送失败：{reason}") from error


def send_company_ops_alert(alert: Mapping[str, Any], env: Mapping[str, str], local: bool = False) -> None:
    # OPS_ALERT_COMPANY_URL 是 origin 主机内网/回环地址（见发布 runbook），GitHub runner 不能直连。
    # 与 #524 一样通过 production environment 的受控 SSH 在 origin 上复用已安装的 sck-ops-alert；
    # 告警 JSON 以 base64 嵌入 stdin 脚本，不把公司 URL、token 或 server.env 内容带到 runner。
    del env
    if local:
        send_local_company_ops_alert(alert)
        return
    command = [
        "ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=20", "origin", "python3", "-",
    ]
    try:
        completed = subprocess.run(
            command,
            input=remote_alert_script(alert),
            capture_output=True,
            text=True,
            timeout=70,
            check=False,
        )
    except (OSError, subprocess.SubprocessError) as error:
        raise ProbeError(f"公司 ops_alert SSH 发送失败：{type(error).__name__}") from error
    if completed.returncode != 0:
        controlled = [
            line.removeprefix("[probe-alert-send] failed: ").strip()
            for line in (completed.stderr or "").splitlines()
            if line.startswith("[probe-alert-send] failed: ")
        ]
        reason = truncate(controlled[-1], 160) if controlled else f"ssh exit {completed.returncode}"
        raise ProbeError(f"公司 ops_alert SSH 发送失败：{reason}")


def build_incident_alert(results: list[CheckResult], state: Mapping[str, Any], now: dt.datetime,
                         key: str = INCIDENT_KEY, title: str = "生产公开面外部拨测连续失败（可用性）") -> dict[str, Any]:
    return {
        "key": key,
        "severity": "critical",
        "title": title,
        # company schema 075/077 的 detail 白名单只保留少量无标识计数/状态；
        # run URL、目标列表与逐检查错误会被公司侧脱敏器丢弃，因此这里不发送它们。
        "detail": {
            "environment": "production",
            "consecutiveFailures": int(state["consecutiveFailures"]),
            "failures": sum(1 for result in results if not result.ok),
            "threshold": 2,
        },
        "source": ALERT_SOURCE,
        "occurred_at": iso_now(now),
    }


def build_recovery_alert(state: Mapping[str, Any], now: dt.datetime,
                         key: str = INCIDENT_KEY, title: str = "生产公开面外部拨测已恢复（可用性）") -> dict[str, Any]:
    started = str(state.get("incidentStartedAt") or "unknown")
    compact = re.sub(r"[^0-9A-Za-z]+", "", started)[:32] or "unknown"
    return {
        "key": f"{key}:recovery:{compact}",
        "severity": "info",
        "title": title,
        "detail": {
            "environment": "production",
            "consecutiveFailures": 0,
            "failures": 0,
            "threshold": 2,
        },
        "source": ALERT_SOURCE,
        "occurred_at": iso_now(now),
    }


def build_test_alert(results: list[CheckResult], run_id: str, now: dt.datetime) -> dict[str, Any]:
    suffix = run_id if RUN_ID_PATTERN.fullmatch(run_id) else "manual"
    return {
        "key": f"{TEST_ALERT_KEY_PREFIX}:{suffix}",
        "severity": "critical",
        "title": "[演练] 生产外部拨测告警链路验证",
        "detail": {
            "environment": "production",
            "consecutiveFailures": sum(1 for result in results if not result.ok),
            "failures": sum(1 for result in results if not result.ok),
            "threshold": 2,
        },
        "source": ALERT_SOURCE,
        "occurred_at": iso_now(now),
    }


def github_api_json(url: str, token: str) -> Any:
    request = urllib.request.Request(url, headers={
        "Accept": "application/vnd.github+json",
        "Authorization": f"Bearer {token}",
        "User-Agent": USER_AGENT,
        "X-GitHub-Api-Version": "2022-11-28",
    })
    with urllib.request.urlopen(request, timeout=GITHUB_API_TIMEOUT_SECONDS) as response:
        return json.loads(response.read().decode("utf-8"))


def deploy_production_active(repo: str, token: str) -> bool | None:
    if not repo or not token:
        return None
    base = f"https://api.github.com/repos/{repo}/actions/workflows/{DEPLOY_WORKFLOW}/runs"
    try:
        for status in ("in_progress", "queued"):
            query = urllib.parse.urlencode({"status": status, "per_page": 1})
            payload = github_api_json(f"{base}?{query}", token)
            runs = payload.get("workflow_runs") if isinstance(payload, dict) else None
            if isinstance(runs, list) and runs:
                return True
        return False
    except (OSError, urllib.error.URLError, TimeoutError, json.JSONDecodeError):
        return None


def deploy_lock_active(path: Path) -> bool:
    try:
        return path.exists()
    except OSError:
        return False


def print_summary(results: list[CheckResult]) -> None:
    for result in results:
        status = "ok" if result.ok else "FAIL"
        detail = f" — {result.error}" if result.error else ""
        print(f"[probe] {status} {result.name} {result.latency_ms}ms{detail}")


def contract_due(contract_state: Mapping[str, Any], now: dt.datetime, interval_seconds: int = CONTRACT_INTERVAL_SECONDS) -> bool:
    last = contract_state.get("lastRunAt")
    if not isinstance(last, str) or not last:
        return True
    try:
        parsed = dt.datetime.fromisoformat(last.replace("Z", "+00:00"))
    except ValueError:
        return True
    return (now - parsed).total_seconds() >= interval_seconds


def apply_check_outcome(results: list[CheckResult], state: dict[str, Any], env: Mapping[str, str],
                        no_alert: bool, local_alert: bool, now: dt.datetime,
                        incident_key: str, incident_title: str, recovery_title: str) -> int:
    """共用告警状态机：直接就地更新传入的 state 切片，返回 exit code 增量。"""
    exit_code = 0
    healthy = all(result.ok for result in results)
    if healthy:
        if state["incidentOpen"]:
            if no_alert:
                print("[probe] 已恢复；--no-alert，未发送恢复通知")
            else:
                try:
                    send_company_ops_alert(build_recovery_alert(state, now, key=incident_key, title=recovery_title), env, local=local_alert)
                except ProbeError as error:
                    print(f"[probe] {truncate(str(error))}", file=sys.stderr)
                    exit_code = 2
                else:
                    print("[probe] 恢复通知已发送到公司 ops_alert")
                    state["incidentOpen"] = False
                    state["incidentStartedAt"] = None
        state["consecutiveFailures"] = 0
        state.pop("firstFailureAt", None)
    else:
        state["consecutiveFailures"] = int(state["consecutiveFailures"]) + 1
        state.setdefault("firstFailureAt", iso_now(now))
        print(f"[probe] 连续失败次数：{state['consecutiveFailures']}")
        if state["consecutiveFailures"] >= 2 and not state["incidentOpen"]:
            if no_alert:
                print("[probe] 达到告警阈值；--no-alert，未发送 incident")
            else:
                try:
                    send_company_ops_alert(build_incident_alert(results, state, now, key=incident_key, title=incident_title), env, local=local_alert)
                except ProbeError as error:
                    print(f"[probe] {truncate(str(error))}", file=sys.stderr)
                    exit_code = 2
                else:
                    print("[probe] incident 已发送到公司 ops_alert")
                    state["incidentOpen"] = True
                    state["incidentStartedAt"] = iso_now(now)
    return exit_code


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--state-file", type=Path, default=Path(".probe-state/state.json"))
    parser.add_argument("--app-base-url", default=os.environ.get("PROBE_APP_BASE_URL", DEFAULT_APP_BASE_URL))
    parser.add_argument("--marketing-base-url", default=os.environ.get("PROBE_MARKETING_BASE_URL", DEFAULT_MARKETING_BASE_URL))
    parser.add_argument("--surreal-ws-url", default=os.environ.get("PROBE_SURREAL_WS_URL", DEFAULT_SURREAL_WS_URL))
    parser.add_argument("--idp-base-url", default=os.environ.get("PROBE_IDP_BASE_URL", DEFAULT_IDP_BASE_URL))
    parser.add_argument("--repo-root", type=Path, default=Path(__file__).resolve().parent.parent,
                        help="claims 模板 sha256 参照的仓库检出根（主机上即 current/ 发布件）")
    parser.add_argument("--contract-interval-seconds", type=int, default=CONTRACT_INTERVAL_SECONDS)
    parser.add_argument("--validate-alert-path", action="store_true", default=os.environ.get("PROBE_VALIDATE_ALERT_PATH") == "true")
    parser.add_argument("--local-alert", action="store_true", help="在 origin 本机直接调用已安装的 sck-ops-alert（systemd timer 用）")
    parser.add_argument("--deploy-lock-path", type=Path, help="存在该 origin 激活锁时抑制本轮拨测与告警")
    parser.add_argument("--no-alert", action="store_true", help="只拨测，不发送公司 ops_alert（本地调试用）")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None, env: Mapping[str, str] | None = None, now: dt.datetime | None = None) -> int:
    args = parse_args(argv)
    env = env or os.environ
    now = now or utcnow()
    repo = env.get("GITHUB_REPOSITORY", "")
    run_id = env.get("GITHUB_RUN_ID", "")

    if args.validate_alert_path:
        targets = ProbeTargets(app_base_url="https://probe-invalid.maplayer.invalid")
        results = run_checks(targets)
        print_summary(results)
        if args.no_alert:
            print("[probe] 演练模式 --no-alert，未发送")
            return 0
        try:
            send_company_ops_alert(build_test_alert(results, run_id, now), env, local=args.local_alert)
        except ProbeError as error:
            print(f"[probe] {truncate(str(error))}", file=sys.stderr)
            return 2
        print("[probe] 演练 incident 已发送到公司 ops_alert")
        return 0

    if args.deploy_lock_path is not None:
        active = deploy_lock_active(args.deploy_lock_path)
        suppression_reason = "origin 发布激活锁存在"
    else:
        active = deploy_production_active(repo, env.get("GITHUB_TOKEN", ""))
        suppression_reason = "Deploy production 正在排队或运行"
    state = read_state(args.state_file)
    if active is True:
        write_state(args.state_file, state)
        print(f"[probe] {suppression_reason}，本轮抑制拨测与告警")
        return 0
    if active is None:
        print("[probe] Deploy production 状态不可确认；继续拨测")

    targets = ProbeTargets(args.app_base_url, args.marketing_base_url, args.surreal_ws_url)
    results = run_checks(targets)
    print_summary(results)
    healthy = all(result.ok for result in results)
    exit_code = apply_check_outcome(
        results, state, env, args.no_alert, args.local_alert, now,
        INCIDENT_KEY,
        "生产公开面外部拨测连续失败（可用性）",
        "生产公开面外部拨测已恢复（可用性）",
    )

    contract_state = state.setdefault("contract", initial_contract_state())
    if contract_due(contract_state, now, args.contract_interval_seconds):
        contract_results = run_contract_checks(targets, args.repo_root, args.idp_base_url)
        print_summary(contract_results)
        contract_state["lastRunAt"] = iso_now(now)
        contract_exit = apply_check_outcome(
            contract_results, contract_state, env, args.no_alert, args.local_alert, now,
            CONTRACT_INCIDENT_KEY,
            "生产公开契约回归连续失败",
            "生产公开契约已恢复",
        )
        exit_code = exit_code or contract_exit
    else:
        print(f"[probe] 契约检查未到周期（{args.contract_interval_seconds // 60} 分钟一轮），本轮跳过")

    state["lastProbeAt"] = iso_now(now)
    state["lastHealthy"] = healthy
    write_state(args.state_file, state)
    return exit_code


if __name__ == "__main__":
    sys.exit(main())
