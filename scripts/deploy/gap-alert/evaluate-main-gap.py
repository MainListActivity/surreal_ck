#!/usr/bin/env python3
"""Deploy gap 纯评估器：输入当前 main 头、线上 release 与 deploy run 摘要，输出告警决策。

无网络、无副作用，供 workflow 取数后调用。判定契约：
- deploy-production 在观察起点后有 job conclusion=failure：真实发布失败，单独告警。
- 否则当前 main 头与 /health x-origin-release 相同，或 main 头是线上 release 的祖先
  （compare status 为 identical/ahead）时清除。
- release 落后 main 但两侧差异全部不在 origin 运行时指纹输入内时，线上进程不需要重启，
  x-origin-release 保持不变也算覆盖；其余情况按 main 新提交未上线告警。
- skipped/cancelled 不算失败：main strict 关闭后，旧发布链被后继覆盖是正常路径。
"""

import argparse
import datetime
import json
import re
import sys
from typing import Any

SHA = re.compile(r"[0-9a-f]{40}")
CLEAR_COMPARE_STATUSES = {"identical", "ahead"}

# 与 scripts/deploy/origin-runtime-fingerprint.py 的输入集合保持一致：
# 集合外改动不会重启 hono origin，x-origin-release 不变不是发布缺口。
RUNTIME_PREFIXES = ("server/", "shared/", "deployer/", "patches/")
RUNTIME_EXACT_FILES = {
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "tsconfig.json",
    "skills-lock.json",
    "bunfig.toml",
    ".npmrc",
    "scripts/deploy/origin-pre-start.sh",
    "scripts/deploy/origin-runtime-fingerprint.py",
}
RUNTIME_EXCLUDED_FILES = {"server/runtime-release.json"}
COMPARE_FILE_LIMIT = 300


def parse_time(value: object) -> datetime.datetime | None:
    if not isinstance(value, str) or not value:
        return None
    try:
        return datetime.datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None


def relevant_deploy_failures(deploy_runs: object, gate_at: str) -> list[dict[str, Any]]:
    if not isinstance(deploy_runs, list):
        return []
    gate_time = parse_time(gate_at)
    if gate_time is None:
        return []
    failures = []
    for run in deploy_runs:
        if not isinstance(run, dict) or run.get("conclusion") != "failure":
            continue
        updated = parse_time(run.get("updated_at") or run.get("created_at"))
        if updated is None or updated < gate_time:
            continue
        if isinstance(run.get("id"), int) and SHA.fullmatch(str(run.get("head_sha") or "")):
            failures.append(run)
    return sorted(failures, key=lambda run: str(run.get("updated_at") or run.get("created_at") or ""), reverse=True)


def runtime_affecting_files(paths: object) -> list[str]:
    if not isinstance(paths, list):
        return []
    affecting = []
    for value in paths:
        if not isinstance(value, str):
            continue
        name = value.lstrip("./")
        if name in RUNTIME_EXCLUDED_FILES or "node_modules/" in name:
            continue
        if name in RUNTIME_EXACT_FILES or any(name.startswith(prefix) for prefix in RUNTIME_PREFIXES):
            affecting.append(name)
    return sorted(set(affecting))


def evaluate(
    *,
    main_head: str,
    release_sha: str,
    compare_status: str,
    compare_files: object,
    deploy_runs: object,
    gate_at: str,
    watcher_run: str,
    wait_minutes: int,
) -> dict[str, Any]:
    failures = relevant_deploy_failures(deploy_runs, gate_at)
    if failures:
        failure = failures[0]
        return {
            "decision": "deploy-failure",
            "alert_kind": "release",
            "alert_run": str(failure["id"]),
            "alert_sha": str(failure["head_sha"]),
            "reason": f"deploy-production run {failure['id']} conclusion=failure",
            "watcher_run": watcher_run,
        }

    covered = (
        SHA.fullmatch(main_head) is not None
        and SHA.fullmatch(release_sha) is not None
        and compare_status in CLEAR_COMPARE_STATUSES
    )
    if covered:
        return {
            "decision": "clear",
            "alert_kind": "none",
            "alert_run": "",
            "alert_sha": "",
            "reason": "current main head is the production release or its ancestor",
            "watcher_run": watcher_run,
        }

    # origin 激活在运行时产物指纹不变时明确跳过重启；此时 x-origin-release 仍指向上一个
    # 有运行时差异的提交。仅在 release 落后 main 且完整差异文件集都不影响指纹输入时，
    # 把这种等价覆盖视为清除。文件列表达到 GitHub compare 单项上限时不按完整集处理。
    if (
        SHA.fullmatch(main_head) is not None
        and SHA.fullmatch(release_sha) is not None
        and compare_status == "behind"
        and isinstance(compare_files, list)
        and len(compare_files) < COMPARE_FILE_LIMIT
        and not runtime_affecting_files(compare_files)
    ):
        return {
            "decision": "clear",
            "alert_kind": "none",
            "alert_run": "",
            "alert_sha": "",
            "reason": "main/release differ only outside origin runtime fingerprint inputs",
            "watcher_run": watcher_run,
        }

    return {
        "decision": "main-gap",
        "alert_kind": "main-gap",
        "alert_run": watcher_run,
        "alert_sha": main_head,
        "reason": f"main head not live after {wait_minutes}m (compare={compare_status or 'unavailable'})",
        "watcher_run": watcher_run,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--main-head", required=True)
    parser.add_argument("--release-sha", required=True)
    parser.add_argument("--compare-status", required=True)
    parser.add_argument("--compare-files-json", required=True)
    parser.add_argument("--deploy-runs-json", required=True)
    parser.add_argument("--gate-at", required=True)
    parser.add_argument("--watcher-run", required=True)
    parser.add_argument("--wait-minutes", type=int, required=True)
    args = parser.parse_args(argv)
    try:
        compare_files = json.loads(args.compare_files_json)
    except json.JSONDecodeError:
        compare_files = None
    try:
        deploy_runs = json.loads(args.deploy_runs_json)
    except json.JSONDecodeError:
        deploy_runs = []
    result = evaluate(
        main_head=args.main_head,
        release_sha=args.release_sha,
        compare_status=args.compare_status,
        compare_files=compare_files,
        deploy_runs=deploy_runs,
        gate_at=args.gate_at,
        watcher_run=args.watcher_run,
        wait_minutes=args.wait_minutes,
    )
    json.dump(result, sys.stdout, ensure_ascii=False, sort_keys=True)
    sys.stdout.write("\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
