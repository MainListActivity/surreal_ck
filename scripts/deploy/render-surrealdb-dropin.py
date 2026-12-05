#!/usr/bin/env python3
"""将非敏感的运行参数渲染为 surrealdb.service drop-in，输出到 stdout。"""

import argparse
import ipaddress
from pathlib import Path
import re
from string import Template


TEMPLATE = Path(__file__).with_name("surrealdb.service.conf.in")
DEFAULT_MEMORY = "6144m"
DEFAULT_BIND = "0.0.0.0:8000"
DEFAULT_ENV_FILE = "/etc/surrealdb/surrealdb.env"


def validate_address(value: str, label: str, *, ip_only: bool = False) -> None:
    match = re.fullmatch(r"([a-zA-Z0-9][a-zA-Z0-9.-]*|\[[0-9a-fA-F:.]+\]):([0-9]{1,5})", value)
    if match is None or not 1 <= int(match[2]) <= 65535:
        raise ValueError(f"{label} 需要有效的主机地址和端口")
    try:
        if match[1].startswith("["):
            ipaddress.IPv6Address(match[1][1:-1])
        elif ip_only:
            ipaddress.IPv4Address(match[1])
    except ValueError:
        raise ValueError(f"{label} 的 IP 地址无效") from None


def render(digest: str, storage: str, *, memory: str = DEFAULT_MEMORY, bind: str = DEFAULT_BIND,
           env_file: str = DEFAULT_ENV_FILE, data_dir: str | None = None, binary: str | None = None,
           write_fence_drain: str = "false") -> str:
    if not re.fullmatch(r"sha256:[0-9a-f]{64}", digest):
        raise ValueError("镜像 digest 必须是 sha256: 加 64 位小写十六进制")
    if not re.fullmatch(r"[1-9][0-9]*m", memory) or int(memory[:-1]) < 6144:
        raise ValueError("内存须使用整数 MiB（m），最低为 6144m")
    if write_fence_drain not in ("true", "false"):
        raise ValueError("--write-fence-drain 仅接受 true 或 false")
    validate_address(bind, "--bind", ip_only=True)
    if storage.startswith("tikv://"):
        validate_address(storage.removeprefix("tikv://"), "TiKV PD")
    elif storage not in ("rocksdb:/data", "surrealkv:/data") or data_dir is None:
        raise ValueError("存储须为 tikv://<PD 地址>:<端口>，或带 --data-dir 的 rocksdb:/data / surrealkv:/data")

    # 参数直接写进 systemd 命令，限制路径字符以避开转义、变量展开和 Podman 挂载分隔符。
    for name, value in (("--env-file", env_file), ("--data-dir", data_dir), ("--binary", binary)):
        if value is not None and not re.fullmatch(r"/[a-zA-Z0-9/_.-]+", value):
            raise ValueError(f"{name} 需要只含字母、数字、斜杠、点、下划线或连字符的绝对路径")

    return Template(TEMPLATE.read_text(encoding="utf-8")).substitute(
        digest=digest, memory=memory, bind=bind, storage=storage, env_file=env_file,
        write_fence_drain=write_fence_drain, data_mount=f" -v {data_dir}:/data" if data_dir else "",
        binary_mount=f" -v {binary}:/surreal-upgrade:ro --entrypoint /surreal-upgrade" if binary else "",
    )


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--digest", required=True)
    parser.add_argument("--storage", required=True)
    parser.add_argument("--memory", default=DEFAULT_MEMORY)
    parser.add_argument("--bind", default=DEFAULT_BIND)
    parser.add_argument("--env-file", default=DEFAULT_ENV_FILE)
    parser.add_argument("--data-dir")
    parser.add_argument("--binary")
    parser.add_argument("--write-fence-drain", default="false")
    args = parser.parse_args()
    try:
        print(render(**vars(args)), end="")
    except (ValueError, OSError) as error:
        parser.error(str(error))


if __name__ == "__main__":
    main()
