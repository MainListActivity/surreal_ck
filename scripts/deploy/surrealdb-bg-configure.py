#!/usr/bin/env python3
"""从实际生效的 surrealdb.service 配置生成蓝绿单元配置，不人工抄写。

事实来源是 DropInPaths 的最后一个 drop-in（systemd 层叠语义：后者覆盖前者）。
提取镜像 digest 引用、/tls 与 /logs 挂载、env-file、内存与存储位置参数，
写出 /etc/surrealdb/blue-green/<颜色>.unit.env。**env-file 不复制内容**——unit.env 只记录
其路径（SURREAL_BG_ENV_FILE），容器每次启动实时读取源文件：生产在 /etc/surrealdb/surrealdb.env
调整参数（如 compaction/GC 间隔）后，任意一色重启即生效，不会因配置时快照而冻结。
输出只含计数与 digest，不打印 ExecStart 参数值和环境变量值。"""

import argparse
import re
import subprocess
import sys
from pathlib import Path

IMAGE_RE = re.compile(r"(ghcr\.io/[a-z0-9/_-]+@sha256:[0-9a-f]{64}|127\.0\.0\.1:\d+/[a-z0-9/_-]+@sha256:[0-9a-f]{64})")
MOUNT_RE = re.compile(r"--mount\s+(type=bind,src=([^,\s]+),dst=([^,\s]+)(?:,ro)?)")
ENVFILE_RE = re.compile(r"--env-file=([^\\ \n]+)")
MEMORY_RE = re.compile(r"--memory=([^\\ \n]+)")
VALID_PATH = re.compile(r"/[a-zA-Z0-9/_.\-]+")


def last_dropin(unit: str, *, runner=subprocess.run) -> Path:
    proc = runner(["systemctl", "show", unit, "-p", "DropInPaths", "--value"],
                  capture_output=True, text=True, check=True)
    raw = proc.stdout.strip()
    if not raw:
        raise ValueError(f"{unit} 无 drop-in——无法确定生效配置")
    return Path(raw.split()[-1])


def unjoin(text: str) -> str:
    # systemd 单元行延续：反斜杠+换行折叠为单逻辑行
    return re.sub(r"\\\n\s*", " ", text)


def parse_execstart(text: str) -> dict:
    flat = unjoin(text)
    images = IMAGE_RE.findall(flat)
    if len(set(images)) != 1 or len(images) < 1:
        raise ValueError(f"镜像 digest 引用不是恰一种（{len(set(images))} 种）")
    mounts = {}
    for _whole, src, dst in MOUNT_RE.findall(flat):
        if not VALID_PATH.fullmatch(src):
            raise ValueError(f"挂载源路径字符不合规: {src[:40]}")
        mounts[dst] = src
    # -v src:dst[:ro] 短格式同样接受（生产 drop-in 两种写法都出现过）
    for src, dst in re.findall(r"(?:^|\s)-v\s+(/[a-zA-Z0-9/_.\-]+):(/[a-zA-Z0-9/_.\-]+)(?::ro)?(?=\s|$)", flat):
        mounts.setdefault(dst, src)
    env_match = ENVFILE_RE.search(flat)
    memory_match = MEMORY_RE.search(flat)
    storage_match = re.search(r"\bstart\s+.*?\s(tikv://[^\s]+|rocksdb:/data|surrealkv:/data)\s*$", flat)
    return {
        "image": images[0],
        "image_ref_count": len(images),
        "mounts": mounts,
        "env_file": env_match.group(1) if env_match else None,
        "memory": memory_match.group(1) if memory_match else None,
        "storage": storage_match.group(1) if storage_match else None,
    }


def render_unit_env(image: str, memory: str, port: int, storage: str,
                    mount_tls: str | None, mount_logs: str | None, env_file: str) -> str:
    lines = [
        "# 由 surrealdb-bg-configure.py 生成，不要手改——改源单元后重新生成。",
        f"SURREAL_BG_IMAGE={image}",
        f"SURREAL_BG_MEMORY={memory}",
        f"SURREAL_BG_PORT={port}",
        f"SURREAL_BG_STORAGE={storage}",
        f"SURREAL_BG_ENV_FILE={env_file}",
    ]
    if mount_tls:
        lines.append(f"SURREAL_BG_MOUNT_TLS=type=bind,src={mount_tls},dst=/tls,ro")
    if mount_logs:
        lines.append(f"SURREAL_BG_MOUNT_LOGS=type=bind,src={mount_logs},dst=/logs")
    return "\n".join(lines) + "\n"


def configure(color: str, *, unit: str = "surrealdb.service",
              out_dir: Path = Path("/etc/surrealdb/blue-green"),
              ports: dict | None = None,
              runner=subprocess.run, writer=None) -> dict:
    ports = ports or {"blue": 18000, "green": 18001}
    if color not in ports:
        raise ValueError("颜色必须为 blue 或 green")
    dp = last_dropin(unit, runner=runner)
    parsed = parse_execstart(dp.read_text(encoding="utf-8"))
    if parsed["image_ref_count"] != 2:
        raise ValueError(f"镜像引用出现 {parsed['image_ref_count']} 次（预期 2：ExecStartPre + ExecStart）")
    for required in ("/tls", "/logs"):
        if required not in parsed["mounts"]:
            raise ValueError(f"生效配置缺少 dst={required} 挂载——蓝绿无法连接 TiKV/写日志")
    if not parsed["env_file"]:
        raise ValueError("生效配置缺少 --env-file")
    if not parsed["storage"]:
        raise ValueError("生效配置缺少存储位置参数")
    env_src = Path(parsed["env_file"])
    if not env_src.is_absolute() or not VALID_PATH.fullmatch(str(env_src)):
        raise ValueError("env-file 必须是字符合规的绝对路径")
    if not env_src.is_file():
        raise ValueError(f"env-file 不存在: {env_src}")

    out_dir.mkdir(parents=True, exist_ok=True)
    memory = parsed["memory"] or "6144m"
    unit_env = render_unit_env(parsed["image"], memory, ports[color], parsed["storage"],
                               parsed["mounts"]["/tls"], parsed["mounts"]["/logs"],
                               str(env_src))
    write = writer or (lambda p, data, mode: (p.write_text(data), p.chmod(mode)))
    unit_path = out_dir / f"{color}.unit.env"
    write(unit_path, unit_env, 0o644)
    # 旧版把 env 内容快照进 <颜色>.container.env——快照语义会让生产 env 变更不生效，
    # 已废弃：存在即删除，避免与实时路径并存造成「到底读哪个」的歧义。
    stale = out_dir / f"{color}.container.env"
    if stale.exists() and writer is None:
        stale.unlink()
    return {
        "color": color,
        "source_dropin": str(dp),
        "image_digest": parsed["image"].split("@", 1)[1][:23] + "…",
        "mounts": len(parsed["mounts"]),
        "unit_env": str(unit_path),
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("color", choices=("blue", "green"))
    parser.add_argument("--unit", default="surrealdb.service")
    parser.add_argument("--out-dir", type=Path, default=Path("/etc/surrealdb/blue-green"))
    args = parser.parse_args()
    try:
        result = configure(args.color, unit=args.unit, out_dir=args.out_dir)
    except (ValueError, OSError, subprocess.CalledProcessError) as error:
        parser.error(str(error))
        return
    print(f"{result['color']}: 来源 {Path(result['source_dropin']).name}，"
          f"digest {result['image_digest']}，挂载 {result['mounts']} 处；"
          f"已写 {result['unit_env']}（env-file 实时引用不复制）")


if __name__ == "__main__":
    main()
