#!/usr/bin/env python3
"""依赖漏洞门禁：解析 osv-scanner JSON，凡 CVSS3.1 base ≥7.0（high/critical）未豁免即退出 1。
豁免在本脚本内实现（osv-scanner v2.7 对 lockfile 扫描不应用 IgnoredVulns，实证），
格式沿用 osv-scanner.toml 的 [[IgnoredVulns]] id/effectiveUntil/reason。"""
import datetime
import json
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from cvss31 import base_score


def load_exemptions(config_path: Path) -> dict[str, str]:
    """解析 osv-scanner.toml 的 [[IgnoredVulns]] 段（CI python<3.11 无 tomllib，
    该文件格式受控为扁平键值，微型解析足够）。"""
    if not config_path.exists():
        return {}
    today = datetime.date.today()
    active = {}
    for block in re.split(r"\[\[IgnoredVulns\]\]", config_path.read_text(encoding="utf-8"))[1:]:
        vid_m = re.search(r'^id\s*=\s*"([^"]+)"', block, re.M)
        if not vid_m:
            continue
        until_m = re.search(r"^effectiveUntil\s*=\s*(\d{4}-\d{2}-\d{2})", block, re.M)
        if until_m and datetime.date.fromisoformat(until_m.group(1)) < today:
            continue
        active[vid_m.group(1)] = ""
    return active


def main() -> int:
    data = json.load(open(sys.argv[1], encoding="utf-8"))
    config = Path(sys.argv[2]) if len(sys.argv) > 2 else Path("osv-scanner.toml")
    exemptions = load_exemptions(config)
    failures = []
    for result in data.get("results", []):
        for pkg in result.get("packages", []):
            for vuln in pkg.get("vulnerabilities", []):
                best = 0.0
                for entry in vuln.get("severity", []):
                    if entry.get("type") == "CVSS_V3" and str(entry.get("score", "")).startswith("CVSS:3.1"):
                        try:
                            best = max(best, base_score(entry["score"]))
                        except (KeyError, ValueError):
                            pass
                if best >= 7.0 and vuln["id"] not in exemptions:
                    groups = vuln.get("affected", [{}])
                    name = groups[0].get("package", {}).get("name", "?") if groups else "?"
                    failures.append((vuln["id"], name, best, vuln.get("summary", "")[:80]))
    if not failures:
        print("dependency-vuln-gate: 无未豁免 high/critical（CVSS3.1 ≥7.0）")
        return 0
    print(f"dependency-vuln-gate: {len(failures)} 条未豁免 high/critical：")
    for vid, name, score, summary in failures:
        print(f"  {vid} {name} CVSS={score} {summary}")
    print("修复或在 osv-scanner.toml 加带 effectiveUntil+reason 的豁免。")
    return 1


if __name__ == "__main__":
    sys.exit(main())
