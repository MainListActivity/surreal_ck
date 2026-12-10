#!/usr/bin/env python3
"""evaluate-run.sh 回归测试——fixture 取自真实发布 run 48635375627 的 7 个 job。

dot 复核反例：该 run 预检与激活都成功且有回执，旧逻辑用前缀计数把预检算进去
（计数 2≠1）误判未覆盖。用例：双成功须通过；仅预检成功（激活失败/跳过）须拒绝。
"""
import json
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).parent
SCRIPT = HERE / "evaluate-run.sh"
FIXTURE = HERE / "fixture-run-48635375627-jobs.json"
RUN_ID = "48635375627"
SHA = "a" * 40
GATE_AT = "2026-12-10T20:00:00Z"


def evaluate(jobs, receipt, run_id=RUN_ID, gate_at=GATE_AT):
    with tempfile.TemporaryDirectory() as tmp:
        jobs_path = Path(tmp) / "jobs.json"
        receipt_path = Path(tmp) / "receipt.json"
        jobs_path.write_text(json.dumps(jobs))
        receipt_path.write_text(json.dumps(receipt))
        return subprocess.run(
            ["bash", str(SCRIPT), str(jobs_path), str(receipt_path), run_id, SHA, gate_at],
            capture_output=True, text=True,
        )


def fixture_jobs():
    return json.loads(FIXTURE.read_text())


def receipt(**overrides):
    base = {"sha": SHA, "run": RUN_ID, "completed_at": "2026-12-10T20:21:00Z"}
    base.update(overrides)
    return base


def expect(name, result, code):
    if result.returncode != code:
        print(f"FAIL {name}: exit {result.returncode} != {code}: {result.stderr[:200]}", file=sys.stderr)
        sys.exit(1)
    print(f"ok {name}")


# 1) 真实 run 元数据：预检+激活+CF 全成功 + 有效回执 → 覆盖成立
expect("both-success-accepts", evaluate(fixture_jobs(), receipt()), 0)

# 2) 仅预检成功：激活 job 失败 → 必须拒绝（ exit 1，不是 0 ）
jobs = fixture_jobs()
for job in jobs["jobs"]:
    if job["name"] == "Hono origin / Hono origin (systemd)":
        job["conclusion"] = "failure"
expect("precheck-only-rejects", evaluate(jobs, receipt()), 1)

# 3) 激活 job  skipped（部署被跳过的真实形态） → 拒绝
jobs = fixture_jobs()
for job in jobs["jobs"]:
    if job["name"] == "Hono origin / Hono origin (systemd)":
        job["conclusion"] = "skipped"
expect("activation-skipped-rejects", evaluate(jobs, receipt()), 1)

# 4) Hono 成功但 Cloudflare 失败（真实出现过） → 拒绝
jobs = fixture_jobs()
for job in jobs["jobs"]:
    if job["name"] == "Cloudflare production":
        job["conclusion"] = "failure"
expect("cloudflare-failure-rejects", evaluate(jobs, receipt()), 1)

# 5) 回执 run 与本 run 不绑定 → 输入无效（exit 2）
expect("receipt-run-mismatch-invalid", evaluate(fixture_jobs(), receipt(run="999")), 2)

# 6) 短 sha → 输入无效
expect("short-sha-invalid", evaluate(fixture_jobs(), receipt(sha=SHA[:7])), 2)

# 7) completed_at 早于 gate_at → 不覆盖
expect("stale-completion-rejects", evaluate(fixture_jobs(), receipt(completed_at="2026-12-10T19:00:00Z")), 1)

print("all evaluate-run cases pass")
