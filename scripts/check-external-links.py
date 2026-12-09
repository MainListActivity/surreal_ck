#!/usr/bin/env python3
"""生产外部链接完整性检查（定时任务，失败只告警不阻塞合并）。

抓取营销站 sitemap 全部页面，收集出站链接（非 www.maplayer.top 的 http(s)），
限速 HEAD/GET 复核；同时粗查内部链接状态与混合内容。发现失效时通过
scripts/production-probe.py 的公司 ops_alert 出口发送 incident（计数制 detail，
URL 与目标清单不离开 runner——公司侧脱敏器本来就会丢弃它们）。

用法：python3 scripts/check-external-links.py [--no-alert]
"""

from __future__ import annotations

import datetime as dt
import importlib.machinery
import importlib.util
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

USER_AGENT = "sck-external-link-check/1.0"
MARKETING_BASE = "https://www.maplayer.top"
SITEMAP_URL = f"{MARKETING_BASE}/sitemap.xml"
INCIDENT_KEY = "production-external-links:broken"
ALERT_SOURCE = "surreal-ck-host"
HTTP_TIMEOUT = 12.0
RATE_LIMIT_SECONDS = 0.15
MAX_PAGES = 40

LINK_RE = re.compile(r'<a\s[^>]*href="([^"]+)', re.IGNORECASE)
ASSET_RE = re.compile(r"""["'(](http://[^"')\s]+\.(?:png|jpe?g|gif|svg|webp|css|js|woff2?))""", re.IGNORECASE)
LOC_RE = re.compile(r"<loc>([^<]+)</loc>")


def fetch(url: str, method: str = "GET") -> tuple[int, str | None]:
    request = urllib.request.Request(url, method=method, headers={"User-Agent": USER_AGENT})
    try:
        with urllib.request.urlopen(request, timeout=HTTP_TIMEOUT) as response:
            if method == "GET":
                response.read(512 * 1024)
            return response.status, None
    except urllib.error.HTTPError as error:
        return error.code, None
    except Exception as error:  # noqa: BLE001 —— 拨测脚本只关心成败与粗粒度原因
        return 0, str(error)[:120]


def main() -> int:
    no_alert = "--no-alert" in sys.argv
    problems: list[str] = []

    status, error = fetch(SITEMAP_URL)
    if status != 200:
        print(f"sitemap 抓取失败：HTTP {status} {error or ''}")
        return 2
    with urllib.request.urlopen(urllib.request.Request(SITEMAP_URL, headers={"User-Agent": USER_AGENT}), timeout=HTTP_TIMEOUT) as response:
        sitemap = response.read(256 * 1024).decode("utf-8", "replace")
    pages = [urllib.parse.urlparse(loc).path for loc in LOC_RE.findall(sitemap)][:MAX_PAGES]
    print(f"页面数：{len(pages)}")

    external: dict[str, None] = {}
    internal: dict[str, None] = {}
    for page in pages:
        url = MARKETING_BASE + page
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": USER_AGENT}), timeout=HTTP_TIMEOUT) as response:
                html = response.read(512 * 1024).decode("utf-8", "replace")
        except Exception as error:  # noqa: BLE001
            problems.append(f"页面 {page} 抓取失败：{str(error)[:80]}")
            continue
        for match in ASSET_RE.findall(html):
            problems.append(f"混合内容 {page}：{match[:80]}")
        for href in LINK_RE.findall(html):
            if href.startswith(("mailto:", "tel:", "javascript:", "#")):
                continue
            if href.startswith("http"):
                host = urllib.parse.urlparse(href).netloc
                if host == "www.maplayer.top":
                    internal[urllib.parse.urlparse(href).path] = None
                elif "/cdn-cgi/" not in href:
                    external[href] = None
            elif href.startswith("/"):
                if not href.startswith("/cdn-cgi/"):
                    internal[href.split("#")[0]] = None
        time.sleep(RATE_LIMIT_SECONDS)

    broken_external = 0
    checked = 0
    for href in sorted(external):
        status, error = fetch(href, method="HEAD")
        if status in (403, 405, 501) or status == 0:
            status, error = fetch(href)
        checked += 1
        if status >= 400 or status == 0:
            broken_external += 1
            problems.append(f"外链失效（{status or error}）：{href[:100]}")
        time.sleep(RATE_LIMIT_SECONDS)

    broken_internal = 0
    for path in sorted(internal):
        if not path:
            continue
        status, error = fetch(MARKETING_BASE + path, method="HEAD")
        if status in (403, 405, 501) or status == 0:
            status, error = fetch(MARKETING_BASE + path)
        if status >= 400 or status == 0:
            broken_internal += 1
            problems.append(f"内部链接失效（{status or error}）：{path}")
        time.sleep(RATE_LIMIT_SECONDS)

    print(f"外链 {checked} 条（失效 {broken_external}），内部链接 {len(internal)} 条（失效 {broken_internal}），问题合计 {len(problems)}")
    for line in problems[:30]:
        print(" -", line)

    if problems and not no_alert:
        try:
            spec = importlib.util.spec_from_file_location("production_probe", Path(__file__).with_name("production-probe.py"))
            if spec is None or spec.loader is None:
                raise RuntimeError("production-probe.py 加载失败")
            probe = importlib.util.module_from_spec(spec)
            sys.modules[spec.name] = probe
            spec.loader.exec_module(probe)
            alert: dict[str, Any] = {
                "key": INCIDENT_KEY,
                "severity": "warning",
                "title": "营销站链接完整性检查发现失效链接",
                "detail": {
                    "environment": "production",
                    "brokenExternal": broken_external,
                    "brokenInternal": broken_internal,
                    "problems": len(problems),
                },
                "source": ALERT_SOURCE,
                "occurred_at": dt.datetime.now(dt.timezone.utc).isoformat(),
            }
            probe.send_company_ops_alert(alert, {})
            print("incident 已通过公司 ops_alert 发送")
        except Exception as error:  # noqa: BLE001
            print(f"::warning::ops_alert 发送失败：{str(error)[:120]}")
    return 1 if problems else 0


if __name__ == "__main__":
    raise SystemExit(main())
