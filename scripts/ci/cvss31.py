"""CVSS 3.1 base score 计算（FIRST 规范），供依赖门禁按 high/critical 过滤。"""
import math

METRICS = {
    "AV": {"N": 0.85, "A": 0.62, "L": 0.55, "P": 0.2},
    "AC": {"L": 0.77, "H": 0.44},
    "PRU": {"N": 0.85, "L": 0.62, "H": 0.27},
    "PRC": {"N": 0.85, "L": 0.68, "H": 0.5},
    "UI": {"N": 0.85, "R": 0.62},
    "CIA": {"H": 0.56, "L": 0.22, "N": 0.0},
}


def base_score(vector: str) -> float:
    parts = dict(kv.split(":") for kv in vector.replace("CVSS:3.1/", "").strip("/").split("/") if ":" in kv)
    scope_changed = parts.get("S") == "C"
    pr = METRICS["PRC" if scope_changed else "PRU"][parts["PR"]]
    exploitability = 8.22 * METRICS["AV"][parts["AV"]] * METRICS["AC"][parts["AC"]] * pr * METRICS["UI"][parts["UI"]]
    impact_sub = 1 - (1 - METRICS["CIA"][parts["C"]]) * (1 - METRICS["CIA"][parts["I"]]) * (1 - METRICS["CIA"][parts["A"]])
    if scope_changed:
        impact = 7.52 * (impact_sub - 0.029) - 3.25 * (impact_sub - 0.02) ** 15
    else:
        impact = 6.42 * impact_sub
    if impact <= 0:
        return 0.0
    raw = min((1.08 if scope_changed else 1.0) * (impact + exploitability), 10.0)
    return math.ceil(raw * 10) / 10
