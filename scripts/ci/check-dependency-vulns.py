#!/usr/bin/env python3
"""依赖漏洞门禁：解析 osv-scanner JSON，凡 CVSS3.1 base ≥7.0（high/critical）即退出 1。
osv-scanner 自身已应用 osv-scanner.toml 的豁免（含到期日），此处只看未豁免残留。"""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from cvss31 import base_score


def main() -> int:
    data = json.load(open(sys.argv[1], encoding="utf-8"))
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
                if best >= 7.0:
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
