#!/usr/bin/env python3
"""Summarize a completed ordinary write calibration from its local log."""

import argparse
import collections
import itertools
import json
import math
import statistics


def relative_delta(rounds, sample_key):
    left, right = [
        statistics.median(
            [duration for block in rounds for duration in block[sample_key][arm]]
        )
        for arm in range(2)
    ]
    return (right / left - 1) * 100


def quantile(values, probability):
    return sorted(values)[math.ceil(len(values) * probability) - 1]


def report(path, metric="end-to-end"):
    sample_key = "internalSamplesMs" if metric == "internal" else "samplesMs"
    groups = collections.defaultdict(list)
    stages = {}
    concurrency = []
    passed = False
    with open(path, encoding="utf-8") as reader:
        for line in reader:
            if line.startswith("(pass) 119 paired ordinary TiKV write cost and concurrent editors"):
                passed = True
            if not line.startswith("WORKBOOK_LIFECYCLE_PROGRESS "):
                continue
            event = json.loads(line.split(" ", 1)[1])
            stages[event["stage"]] = event
            if event["stage"] == "paired-round-complete":
                groups[event["tableClass"], event["actor"], event["mode"]].append(event)
            elif event["stage"] == "concurrency-complete":
                concurrency.append(event)
    if (not passed or len(concurrency) != 2 or any(not x.get("valid") for x in concurrency)
            or stages.get("experiment-start", {}).get("mode") not in ("calibration", "internal-calibration")
            or stages["experiment-start"]["rounds"] != 8
            or not {"readback-complete", "cleanup-complete"}.issubset(stages)
            or len(groups) != 8):
        raise ValueError("incomplete calibration")
    if metric == "internal" and stages["experiment-start"]["mode"] != "internal-calibration":
        raise ValueError("internal calibration required")
    result = []
    for key, rounds in groups.items():
        table, actor, workload = key
        count = 80 if workload == "single" else 10
        strata = collections.defaultdict(list)
        for block in rounds:
            if (block["baseline"]["samples"] != count
                    or block["candidate"]["samples"] != count
                    or block["baseline"]["failures"] or block["candidate"]["failures"]
                    or any(len(arm) != count or any(not math.isfinite(v) or v <= 0 for v in arm)
                           for arm in block[sample_key])
                    or (metric == "internal" and any(
                        arm["internal"]["samples"] != count or arm["internal"]["metricFailures"]
                        for arm in [block["baseline"], block["candidate"]]
                    ))):
                raise ValueError("incomplete or invalid calibration observations")
            strata[block["order"][0], block["workloadFirst"]].append(block)
        if len(rounds) != 8 or sorted(r["round"] for r in rounds) != list(range(1, 9)) or len(strata) != 4 or any(len(x) != 2 for x in strata.values()):
            raise ValueError("calibration did not balance both orders")
        # Within each of the four strata, resample its two paired rounds with
        # replacement. Enumerate all 4**4 equally weighted combinations.
        choices = [list(itertools.product(cell, repeat=2)) for cell in strata.values()]
        distribution = [
            relative_delta([block for cell in draw for block in cell], sample_key)
            for draw in itertools.product(*choices)
        ]
        pooled = relative_delta(rounds, sample_key)
        low, high = quantile(distribution, 0.025), quantile(distribution, 0.975)
        halfwidth = max(pooled - low, high - pooled)
        target = 5 if workload == "single" else 7.5
        # Projection only: this inverse-square-root estimate does not remedy
        # a persistent arm bias. Freeze an adequate plan before comparing versions.
        projected_rounds = max(8, 4 * math.ceil(8 * (halfwidth / target) ** 2 / 4))
        deltas = [relative_delta([block], sample_key) for block in rounds]
        result.append({
            "table": table, "actor": actor, "workload": workload, "metric": metric,
            "rounds": 8, "perArm": 8 * count,
            "pooledDeltaPct": pooled, "roundRangePct": [min(deltas), max(deltas)],
            "empirical95Pct": [low, high], "halfwidthPctPoints": halfwidth,
            "includesZero": low <= 0 <= high, "intervalWithinFivePct": low >= -5 and high <= 5,
            "targetHalfwidthPctPoints": target,
            "projectedRounds": projected_rounds,
        })
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(__doc__)
    parser.add_argument("log")
    parser.add_argument("--metric", choices=("end-to-end", "internal"), default="end-to-end")
    args = parser.parse_args()
    print(json.dumps(report(args.log, args.metric), indent=2))
