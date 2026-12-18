#!/usr/bin/env python3
"""匿名 podman 卷清理：只读列举 + --apply 精确删除清单内卷。

背景：早期试导入每起一次容器，镜像声明的 /logs、/data 各泄漏一个匿名卷
（生产积累约 30 个）。来源已在 #1060 修复（--tmpfs 覆盖），本脚本清理存量。

安全口径（维护者裁定）：
- 不用 podman volume prune——它无差别删所有未引用卷，包括别人有意保留的
- 只删同时满足全部条件的卷：匿名（64 位十六进制名）、无任何容器引用
  （含已停止容器）、创建时间早于阈值、不属于任何命名卷白名单
- 默认只读列举；--apply 也只删本次列举出的清单，逐一 podman volume rm
- 生产 podman 是 rootful——用 sudo podman（与试导入泄漏同一存储域）
"""
import argparse
import json
import re
import subprocess
import sys
import time

ANONYMOUS = re.compile(r"^[0-9a-f]{64}$")


def podman(args, capture=True):
    cmd = ["sudo", "podman"] + args
    return subprocess.run(cmd, capture_output=capture, text=True, timeout=60)


def list_volumes():
    r = podman(["volume", "ls", "--format", "json"])
    if r.returncode != 0:
        raise SystemExit(f"podman volume ls 失败：{r.stderr[-200:]}")
    return json.loads(r.stdout or "[]")


def referenced_volumes():
    """全部容器（含已停止）引用到的卷名集合。
    podman ps 的 Mounts 只给目标路径不给卷名（实证）——必须逐容器 inspect。"""
    r = podman(["ps", "-a", "--format", "{{.ID}}"])
    if r.returncode != 0:
        raise SystemExit(f"podman ps 失败：{r.stderr[-200:]}")
    ids = [line.strip() for line in r.stdout.splitlines() if line.strip()]
    names = set()
    if not ids:
        return names
    r = podman(["inspect"] + ids)
    if r.returncode != 0:
        raise SystemExit(f"podman inspect 失败：{r.stderr[-200:]}")
    for container in json.loads(r.stdout):
        for mount in container.get("Mounts", []):
            if isinstance(mount, dict) and mount.get("Type") == "volume" and mount.get("Name"):
                names.add(mount["Name"])
    return names


def inspect_volume(name):
    r = podman(["volume", "inspect", name, "--format", "json"])
    if r.returncode != 0:
        return {}
    try:
        data = json.loads(r.stdout)
        return data[0] if isinstance(data, list) and data else data
    except Exception:
        return {}


def classify(volume, referenced, min_age_hours, now=None):
    """返回 (deletable, reasons)。保守原则：任一不确定即不可删。"""
    now = now or time.time()
    name = volume.get("Name", "")
    reasons = []
    if not ANONYMOUS.match(name):
        return False, ["非匿名卷（命名卷可能有人为用途）"]
    if name in referenced:
        return False, ["仍被容器引用"]
    created = volume.get("CreatedAt") or ""
    age_h = None
    if created:
        try:
            # podman 输出 RFC3339 带纳秒——截到秒解析
            stamp = time.strptime(created[:19], "%Y-%m-%dT%H:%M:%S")
            age_h = (now - time.mktime(stamp)) / 3600
            # CreatedAt 是 UTC——time.mktime 按本地时区会偏，用 UTC 重算
            age_h = (now - calendar_timegm(stamp)) / 3600
        except Exception:
            pass
    if age_h is None:
        inspect = inspect_volume(name)
        created = inspect.get("CreatedAt", "")
        try:
            stamp = time.strptime(created[:19], "%Y-%m-%dT%H:%M:%S")
            age_h = (now - calendar_timegm(stamp)) / 3600
        except Exception:
            return False, ["创建时间不可解析——保守跳过"]
    if age_h < min_age_hours:
        return False, [f"年龄 {age_h:.1f}h 不足阈值 {min_age_hours}h（可能在用）"]
    reasons.append(f"匿名未引用，年龄 {age_h:.1f}h")
    return True, reasons


def calendar_timegm(stamp):
    """timegm 不依赖 calendar 模块导入差异。"""
    import calendar
    return calendar.timegm(stamp)


def main():
    ap = argparse.ArgumentParser(description="匿名 podman 卷只读列举与精确清理")
    ap.add_argument("--apply", action="store_true", help="删除清单内卷（默认只读列举）")
    ap.add_argument("--min-age-hours", type=float, default=24,
                    help="创建时间早于此小时数才可删（默认 24）")
    ap.add_argument("--yes", action="store_true", help="--apply 免确认（脚本/定时器用）")
    args = ap.parse_args()

    volumes = list_volumes()
    referenced = referenced_volumes()
    deletable = []
    skipped = []
    for volume in volumes:
        ok, reasons = classify(volume, referenced, args.min_age_hours)
        entry = {"name": volume.get("Name", ""), "driver": volume.get("Driver", ""),
                 "created": volume.get("CreatedAt", ""), "reasons": reasons}
        (deletable if ok else skipped).append(entry)

    out = {"mode": "apply" if args.apply else "list",
           "total_volumes": len(volumes), "referenced_count": len(referenced),
           "deletable": deletable, "skipped_count": len(skipped)}
    print(json.dumps(out, ensure_ascii=False, indent=1))
    if not args.apply:
        if deletable:
            print(f"\n只读列举：{len(deletable)} 个可删——加 --apply 执行（逐一名单删除，不用 prune）",
                  file=sys.stderr)
        return

    if not deletable:
        print("没有可删的卷", file=sys.stderr)
        return
    if not args.yes:
        names = ", ".join(d["name"][:16] for d in deletable[:5])
        answer = input(f"将删除 {len(deletable)} 个卷（{names}…）——输入 yes 确认：")
        if answer.strip() != "yes":
            print("未确认，退出", file=sys.stderr)
            sys.exit(1)
    failures = []
    for entry in deletable:
        r = podman(["volume", "rm", entry["name"]])
        if r.returncode != 0:
            failures.append({"name": entry["name"], "error": r.stderr[-120:]})
        else:
            print(f"deleted {entry['name'][:16]}", file=sys.stderr)
    if failures:
        print(json.dumps({"status": "partial", "failures": failures}, ensure_ascii=False))
        sys.exit(1)
    print(json.dumps({"status": "ok", "deleted": len(deletable)}))


if __name__ == "__main__":
    main()
