#!/usr/bin/env python3
"""Analyze the single predeclared ordinary three-arm fallback log."""

import argparse
import collections
import json
import math
import random
import statistics

ROUNDS = 12
DRAWS = 4096
SEED = 20261228
PAIRS = [(0, 1, "B/A"), (0, 2, "C/A"), (1, 2, "C/B")]


def pooled_medians(blocks, key):
    return [
        statistics.median([value for block in blocks for value in block[key][arm]])
        for arm in range(3)
    ]


def delta(medians, left, right):
    return (medians[right] / medians[left] - 1) * 100


def quantile(values, probability):
    return sorted(values)[math.ceil(len(values) * probability) - 1]


def analyze(rounds, count, key):
    if len(rounds) != ROUNDS or any(
        len(block.get(key, [])) != 3
        or any(len(arm) != count or any(not math.isfinite(v) or v <= 0 for v in arm)
               for arm in block[key])
        or any(arm["failures"] or arm["samples"] != count for arm in block["arms"])
        for block in rounds
    ):
        return {"valid": False, "reason": "incomplete or failed paired sample"}
    if key == "internalSamplesMs" and any(
        arm["internal"]["samples"] != count or arm["internal"]["metricFailures"]
        for block in rounds for arm in block["arms"]
    ):
        return {"valid": False, "reason": "internal reference not fully attributable"}
    # Independent matched whole rounds, stratified by the predeclared first
    # workload, keep the three observations paired in every bootstrap draw.
    strata = [[r for r in rounds if r["workloadFirst"] == first] for first in ("single", "batch")]
    if [len(stratum) for stratum in strata] != [6, 6]:
        raise ValueError("unbalanced workload order")
    pooled = pooled_medians(rounds, key)
    rnd = random.Random(SEED)
    distributions = {label: [] for _, _, label in PAIRS}
    for _ in range(DRAWS):
        sample = [rnd.choice(stratum) for stratum in strata for _ in stratum]
        medians = pooled_medians(sample, key)
        for left, right, label in PAIRS:
            distributions[label].append(delta(medians, left, right))
    pairs = []
    for left, right, label in PAIRS:
        values = distributions[label]
        low, high = quantile(values, 0.025), quantile(values, 0.975)
        estimated = delta(pooled, left, right)
        pairs.append({
            "pair": label, "pooledDeltaPct": estimated,
            "empirical95Pct": [low, high],
            "roundRangePct": [
                min(delta(pooled_medians([block], key), left, right) for block in rounds),
                max(delta(pooled_medians([block], key), left, right) for block in rounds),
            ],
        })
    control = pairs[0]
    lower, upper = control["empirical95Pct"]
    # The reverse direction is included for a symmetric description of the
    # observed control envelope, not subtracted from candidate effects.
    reverse = [100 * (1 / (1 + bound / 100) - 1) for bound in [lower, upper]]
    envelope = max(abs(v) for v in [lower, upper, *reverse])
    for pair in pairs[1:]:
        lo, hi = pair["empirical95Pct"]
        pair["pointOutsideControlEnvelope"] = abs(pair["pooledDeltaPct"]) > envelope
        pair["intervalEntirelyOutsideControlEnvelope"] = lo > envelope or hi < -envelope
    return {"valid": True, "p50Ms": pooled, "pairs": pairs, "absoluteControlEnvelopePct": envelope}


def report(path):
    groups = collections.defaultdict(list)
    summaries = {}
    concurr = []
    readbacks = []
    start = end = None
    test_result = "unfinished"
    with open(path, encoding="utf-8") as reader:
        for line in reader:
            if line.startswith("(pass) ordinary three-arm TiKV write comparison"):
                test_result = "pass"
            elif line.startswith("(fail) ordinary three-arm TiKV write comparison"):
                test_result = "fail"
            elif line.startswith("WORKBOOK_LIFECYCLE_PROGRESS "):
                event = json.loads(line.split(" ", 1)[1])
                stage = event["stage"]
                if stage == "triple-experiment-start":
                    start = event
                elif stage == "triple-round-complete":
                    groups[event["tableClass"], event["actor"], event["mode"]].append(event)
                elif stage == "triple-cost-complete":
                    event.pop("rounds", None)
                    summaries[event["table"], event["actor"], event["mode"]] = event
                elif stage == "triple-concurrency-complete":
                    concurr.append(event)
                elif stage == "triple-readback":
                    readbacks.append(event)
                elif stage == "triple-cleanup-complete":
                    end = event
    if not start or start.get("mode") != "triple-endpoint" or start.get("rounds") != ROUNDS or start.get("arms") != [118, 118, 119]:
        raise ValueError("expected the predeclared triple-endpoint experiment")
    analyses = []
    for key, rounds in groups.items():
        table, actor, mode = key
        cells = {(tuple(block["order"]), block["workloadFirst"]) for block in rounds}
        valid_schedule = len(rounds) == ROUNDS and len(cells) == ROUNDS and sorted(block["round"] for block in rounds) == list(range(1, ROUNDS + 1))
        count = 80 if mode == "single" else 10
        analysis = {
            "table": table, "actor": actor, "workload": mode,
            "validSchedule": valid_schedule, "summary": summaries.get(key),
            "endpoint": analyze(rounds, count, "samplesMs") if valid_schedule else {"valid": False},
            "internalReference": analyze(rounds, count, "internalSamplesMs") if valid_schedule else {"valid": False},
        }
        if analysis["endpoint"].get("valid"):
            limit = 10 if mode == "single" else 15
            for pair in analysis["endpoint"]["pairs"][1:]:
                lo, hi = pair["empirical95Pct"]
                pair["descriptiveRelationToLatencyBudget"] = (
                    "below" if hi < limit else "above" if lo > limit else "crosses-or-touches"
                )
        analyses.append(analysis)
    return {
        "start": start["utc"], "cleanup": end, "testResult": test_result,
        "expectedGroupCount": 8, "actualGroupCount": len(analyses),
        "bootstrapDraws": DRAWS, "seed": SEED, "groups": analyses,
        "concurrency": concurr, "readbacks": readbacks,
        "operatorDecisionRequired": True,
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(__doc__)
    parser.add_argument("log")
    args = parser.parse_args()
    print(json.dumps(report(args.log), indent=2))
