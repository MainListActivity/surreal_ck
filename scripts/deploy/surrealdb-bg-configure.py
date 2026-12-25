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
    # 全部容器级 --env：--env=NAME=value 与 --env NAME=value 两种写法。
    # 这些变量直接写在 drop-in 的 ExecStart 里——不提取就会在蓝绿单元里静默丢失。
    envs: dict[str, str] = {}
    for match in re.finditer(r"--env(?:=|\s+)([A-Z_][A-Z0-9_]*)(?:=([^\s]+))?(?=\s|$)", flat):
        name, value = match.group(1), match.group(2)
        if value is not None:
            envs[name] = value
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
    # 行尾匹配必须按行（re.M）：生产 drop-in 在 ExecStart 之后还有 ExecStop 等行，
    # 用整个文本末尾($不带 re.M)会失配导致 prepare 直接失败（生产实证）。
    storage_match = re.search(r"\bstart\s+.*?\s(tikv://[^\s]+|rocksdb:/data|surrealkv:/data)[ \t]*$", flat, re.M)
    return {
        "image": images[0],
        "image_ref_count": len(images),
        "mounts": mounts,
        "env_file": env_match.group(1) if env_match else None,
        "memory": memory_match.group(1) if memory_match else None,
        "storage": storage_match.group(1) if storage_match else None,
        "envs": envs,
    }


# 单元模板硬编码控制的容器变量：蓝绿正确性依赖模板值（如 SOLE_CATALOG_WRITER=false、
# peer 端点按色注入），即使 drop-in 里显式写了同名变量也不携带进 extra.env——模板永远赢。
TEMPLATE_CONTROLLED_ENVS = frozenset({
    "SURREAL_TIKV_TLS_CA_PATH",
    "SURREAL_TIKV_TLS_CERT_PATH",
    "SURREAL_TIKV_TLS_KEY_PATH",
    "SURREAL_QUOTA_WRITE_FENCE_DRAIN",
    "SURREAL_TIKV_SOLE_CATALOG_WRITER",
    "SURREAL_LIVE_PEER_FORWARD",
    "SURREAL_LIVE_PEER_ENDPOINT",
})

ENV_VALUE_RE = re.compile(r"^[A-Za-z0-9/_.:@%+,=\-]*$")


MIN_DECODING_MESSAGE_SIZE = 160 * 1024 * 1024


def render_extra_env(envs: dict) -> tuple[str, list]:
    """drop-in ExecStart 里显式 --env 的携带文件内容。模板控制变量除外（模板赢）。
    返回 (内容, 被模板覆盖的变量名列表)——任何无法安全序列化的值直接拒绝。"""
    overridden = sorted(k for k in envs if k in TEMPLATE_CONTROLLED_ENVS)
    lines = [
        "# 由 surrealdb-bg-configure.py 从 legacy drop-in ExecStart 的显式 --env 携带生成，不要手改。",
        "# 语义与 legacy 一致：显式 --env 覆盖共享 env-file 同名值（本文件在 podman 命令行里排在其后）。",
    ]
    for name in sorted(envs):
        if name in TEMPLATE_CONTROLLED_ENVS:
            continue
        value = envs[name]
        if not ENV_VALUE_RE.fullmatch(value):
            raise ValueError(f"--env {name} 的值含无法安全携带的字符——拒绝生成，请人工核对")
        lines.append(f"{name}={value}")
    return "\n".join(lines) + "\n", overridden


def render_unit_env(image: str, memory: str, port: int, storage: str,
                    mount_tls: str | None, mount_logs: str | None, env_file: str) -> str:
    lines = [
        "# 由 surrealdb-bg-configure.py 生成，不要手改——改源单元后重新生成。",
        f"SURREAL_BG_IMAGE={image}",
        f"SURREAL_BG_MEMORY={memory}",
        f"SURREAL_BG_PORT={port}",
        f"SURREAL_BG_STORAGE={storage}",
        f"SURREAL_BG_ENV_FILE={env_file}",
        # 兜底默认 false——sole.env 缺失时模板变量不为空串（空串会让引擎启动失败）。
        # 运行期翻转由 <色>.sole.env 覆盖本行，不要改这里。
        "SURREAL_BG_SOLE_WRITER=false",
    ]
    if mount_tls:
        lines.append(f"SURREAL_BG_MOUNT_TLS=type=bind,src={mount_tls},dst=/tls,ro")
    if mount_logs:
        lines.append(f"SURREAL_BG_MOUNT_LOGS=type=bind,src={mount_logs},dst=/logs")
    return "\n".join(lines) + "\n"


def configure(color: str, *, unit: str = "surrealdb.service",
              out_dir: Path = Path("/etc/surrealdb/blue-green"),
              ports: dict | None = None,
              image_override: str | None = None,
              runner=subprocess.run, writer=None) -> dict:
    ports = ports or {"blue": 18000, "green": 18001}
    if color not in ports:
        raise ValueError("颜色必须为 blue 或 green")
    dp = last_dropin(unit, runner=runner)
    parsed = parse_execstart(dp.read_text(encoding="utf-8"))
    if image_override is not None:
        # 升级路径：新镜像由 prepare 显式指定（digest 引用），不再来自 legacy drop-in
        if not IMAGE_RE.fullmatch(image_override):
            raise ValueError("显式镜像必须是完整 digest 引用（repo@sha256:<64hex>）")
        parsed["image"] = image_override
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
    # drop-in 显式 --env 全量携带——逐项有着落：模板控制变量由模板接管（计数报告），
    # 其余全部写入 extra.env（ podman 命令行里排在共享 env-file 之后，保持 legacy 覆盖语义）。
    # ENCODING 是恢复链与日常大值写入的必需项（<4MB 单 mutation 写入必失败）。
    # 老 drop-in 缺它时携带机制不会凭空产生——按 render 模板值兜底注入，
    # 生产实证该缺陷前补齐；drop-in 里显式存在时以显式值为准（携带语义不变）。
    # MUTATION_SIZE_LIMIT 同理：v3 引入的单 mutation 预检默认 8MiB，不设会把
    # 生产 15MB 级单值写入打回——它必须和 gRPC ENCODING 上限一致，
    # TiKV raft-entry-max-size 不小于它（见 docs/runbooks/bg-switch.md 配置一致性约束）。
    # DECODING 是读取侧上限，要装得下一整批而不是一个值：导出每批 EXPORT_BATCH_SIZE=8 行，
    # 单值最大 16MiB，8 行合计 128MiB，留余量取 160MiB。等于 16MiB 时，几个大值相邻就会让
    # 整轮备份失败。老 drop-in 显式写的是 16MiB，所以这里按下限处理，不沿用更小的显式值。
    carry_envs = dict(parsed["envs"])
    if parsed["storage"].startswith("tikv://"):
        carry_envs.setdefault("SURREAL_TIKV_GRPC_MAX_ENCODING_MESSAGE_SIZE", "16777216")
        decoding = carry_envs.get("SURREAL_TIKV_GRPC_MAX_DECODING_MESSAGE_SIZE", "")
        if not decoding.isdigit() or int(decoding) < MIN_DECODING_MESSAGE_SIZE:
            carry_envs["SURREAL_TIKV_GRPC_MAX_DECODING_MESSAGE_SIZE"] = str(MIN_DECODING_MESSAGE_SIZE)
        carry_envs.setdefault("SURREAL_TIKV_MUTATION_SIZE_LIMIT", "16777216")
    extra_content, overridden = render_extra_env(carry_envs)
    extra_path = out_dir / f"{color}.extra.env"
    write(extra_path, extra_content, 0o644)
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
        "extra_env": str(extra_path),
        "carried_envs": len(parsed["envs"]) - len(overridden),
        "template_overridden_envs": len(overridden),
        "image_override": image_override is not None,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("color", choices=("blue", "green"))
    parser.add_argument("--unit", default="surrealdb.service")
    parser.add_argument("--out-dir", type=Path, default=Path("/etc/surrealdb/blue-green"))
    parser.add_argument("--image", help="显式镜像 digest 引用（升级时用新镜像，不读 legacy drop-in）")
    args = parser.parse_args()
    try:
        result = configure(args.color, unit=args.unit, out_dir=args.out_dir,
                           image_override=args.image)
    except (ValueError, OSError, subprocess.CalledProcessError) as error:
        parser.error(str(error))
        return
    print(f"{result['color']}: 来源 {Path(result['source_dropin']).name}，"
          f"digest {result['image_digest']}{'（显式指定）' if result['image_override'] else ''}，"
          f"挂载 {result['mounts']} 处；已写 {result['unit_env']}（env-file 实时引用不复制）；"
          f"drop-in 显式 env 携带 {result['carried_envs']} 项进 extra.env、"
          f"模板接管 {result['template_overridden_envs']} 项")


if __name__ == "__main__":
    main()
