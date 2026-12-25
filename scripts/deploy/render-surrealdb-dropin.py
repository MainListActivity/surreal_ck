#!/usr/bin/env python3
"""将非敏感的运行参数渲染为 surrealdb.service drop-in，输出到 stdout。"""

import argparse
import ipaddress
from pathlib import Path
import re
from string import Template


TEMPLATE = Path(__file__).with_name("surrealdb.service.conf.in")
DEFAULT_MEMORY = "6144m"
DEFAULT_TIKV_BIND = "127.0.0.1:8000"
DEFAULT_FILE_BIND = "0.0.0.0:8000"
DEFAULT_ENV_FILE = "/etc/surrealdb/surrealdb.env"
DEFAULT_WRITE_FENCE_DRAIN = "true"
IMAGE_REPOSITORY = "ghcr.io/mainlistactivity/surrealdb-native-quota"
TIKV_UNITS = "sck-tikv-pd.service sck-tikv-store.service"
# 不用 --allow-all：它会打开 guest、出站网络和脚本能力。服务端默认已允许普通函数与
# arbitrary query；这里只保留 record/system 查询主体，禁用 http/file 函数族；出站网络只放行
# IdP JWKS host（admin/participant token 验签依赖它），其余全部拒绝。
# 裸 --deny-net 是“全部拒绝”的零值形式，后面必须紧跟另一个选项，避免把 storage 位置参数吃成网络目标。
CAPABILITY_OPTIONS = "--allow-net o.maplayer.top --deny-net --allow-funcs --deny-funcs http,file --allow-arbitrary-query record,system --deny-guests"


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


def render(digest: str, storage: str, *, memory: str = DEFAULT_MEMORY, bind: str | None = None,
           env_file: str = DEFAULT_ENV_FILE, data_dir: str | None = None, binary: str | None = None,
           tls_dir: str | None = None, log_dir: str | None = None,
           write_fence_drain: str = DEFAULT_WRITE_FENCE_DRAIN,
           query_timeout: str = "30s", transaction_timeout: str = "30s") -> str:
    if not re.fullmatch(r"sha256:[0-9a-f]{64}", digest):
        raise ValueError("镜像 digest 必须是 sha256: 加 64 位小写十六进制")
    if not re.fullmatch(r"[1-9][0-9]*m", memory) or int(memory[:-1]) < 6144:
        raise ValueError("内存须使用整数 MiB（m），最低为 6144m")
    if write_fence_drain not in ("true", "false"):
        raise ValueError("--write-fence-drain 仅接受 true 或 false")
    for label, timeout in (("--query-timeout", query_timeout), ("--transaction-timeout", transaction_timeout)):
        if timeout != "0" and not re.fullmatch(r"[1-9][0-9]*s", timeout):
            raise ValueError(f"{label} 需要整数秒（如 30s）或 0（禁用）")
    tikv = storage.startswith("tikv://")
    if bind is None:
        bind = DEFAULT_TIKV_BIND if tikv else DEFAULT_FILE_BIND
    validate_address(bind, "--bind", ip_only=True)
    if tikv:
        validate_address(storage.removeprefix("tikv://"), "TiKV PD")
    elif storage not in ("rocksdb:/data", "surrealkv:/data") or data_dir is None:
        raise ValueError("存储须为 tikv://<PD 地址>:<端口>，或带 --data-dir 的 rocksdb:/data / surrealkv:/data")
    if tls_dir is not None and not tikv:
        raise ValueError("--tls-dir 仅适用于 TiKV")

    # 参数直接写进 systemd 命令，限制路径字符以避开转义、变量展开和 Podman 挂载分隔符。
    for name, value in (("--env-file", env_file), ("--data-dir", data_dir), ("--binary", binary),
                        ("--tls-dir", tls_dir), ("--log-dir", log_dir)):
        if value is not None and not re.fullmatch(r"/[a-zA-Z0-9/_.-]+", value):
            raise ValueError(f"{name} 需要只含字母、数字、斜杠、点、下划线或连字符的绝对路径")

    image = f"{IMAGE_REPOSITORY}@{digest}"
    options: list[str] = []
    if tls_dir:
        options.append(f"--mount type=bind,src={tls_dir},dst=/tls,ro")
    if log_dir:
        options.append(f"--mount type=bind,src={log_dir},dst=/logs")
    if tls_dir:
        options.extend([
            "--env SURREAL_TIKV_TLS_CA_PATH=/tls/ca.pem",
            "--env SURREAL_TIKV_TLS_CERT_PATH=/tls/tls.pem",
            "--env SURREAL_TIKV_TLS_KEY_PATH=/tls/tls.key",
        ])
    if tikv:
        options.extend([
            "--env SURREAL_VM_QUANTUM=16",
            "--env SURREAL_EXPORT_BATCH_SIZE=8",
            # 装得下一批 8 行、每行最大 16MiB，再留余量。
            "--env SURREAL_TIKV_GRPC_MAX_DECODING_MESSAGE_SIZE=167772160",
            # 写入侧消息上限与读取侧对齐：单 mutation 超 4MB 即「commit outcome unknown」
            # （演练机因果实证）——大值库恢复与日常大字段写入都依赖此项。
            "--env SURREAL_TIKV_GRPC_MAX_ENCODING_MESSAGE_SIZE=16777216",
        ])
    # 超时是备份写围栏沉降窗口的上界依据：围栏生效后新写被杜绝，在途写由超时
    # 终结，超时+余量之外不可能再有提交落地。0 = 禁用（仅限明确无备份围栏场景）。
    if query_timeout != "0":
        options.append(f"--env SURREAL_QUERY_TIMEOUT={query_timeout}")
    if transaction_timeout != "0":
        options.append(f"--env SURREAL_TRANSACTION_TIMEOUT={transaction_timeout}")

    # 文件后端仍由旧版迁移流程使用，沿用其 UID、监听默认值及挂载语义。
    if tikv:
        unit = f"[Unit]\nWants={TIKV_UNITS}\nAfter={TIKV_UNITS}\n\n"
        image_check = f"ExecStartPre=/usr/bin/podman image exists {image}\n"
        container_options = (
            "--pull=never --network=host \\\n"
            "    --user=65532:65532 --cap-drop=ALL --security-opt=no-new-privileges"
        )
        memory_options = f"--memory={memory} --memory-swap={memory} --image-volume=ignore"
        env_file_option = f"--env-file={env_file}"
        start_options = f"--bind={bind} --no-defaults {CAPABILITY_OPTIONS}"
        stop = "\nExecStop=\nExecStop=/usr/bin/podman stop -t 30 surrealdb\nTimeoutStopSec=45s"
    else:
        unit = image_check = stop = ""
        container_options = "--user 0 --network host"
        memory_options = f"--memory {memory} --memory-swap {memory}"
        env_file_option = f"--env-file {env_file}"
        start_options = f"--bind {bind} {CAPABILITY_OPTIONS}"

    return Template(TEMPLATE.read_text(encoding="utf-8")).substitute(
        unit=unit, image_check=image_check, image=image, container_options=container_options,
        memory_options=memory_options, env_file_option=env_file_option,
        mounts_and_tikv_env="".join(f"    {option} \\\n" for option in options),
        start_options=start_options, storage=storage, stop=stop,
        write_fence_drain=write_fence_drain, data_mount=f" -v {data_dir}:/data" if data_dir else "",
        binary_mount=f" -v {binary}:/surreal-upgrade:ro --entrypoint /surreal-upgrade" if binary else "",
    )


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--digest", required=True, help="已晋升的公司 fork 镜像摘要，格式为 sha256:<64 位十六进制>")
    parser.add_argument("--storage", required=True, help="tikv://<PD 地址>:<端口>，或文件后端 rocksdb:/data / surrealkv:/data")
    parser.add_argument("--memory", default=DEFAULT_MEMORY)
    parser.add_argument("--bind", help=f"TiKV 默认 {DEFAULT_TIKV_BIND}，文件后端默认 {DEFAULT_FILE_BIND}")
    parser.add_argument("--env-file", default=DEFAULT_ENV_FILE)
    parser.add_argument("--data-dir")
    parser.add_argument("--binary")
    parser.add_argument("--tls-dir", help="TiKV TLS 目录，包含 ca.pem、tls.pem 和 tls.key，只读挂载到 /tls")
    parser.add_argument("--log-dir", help="日志目录，挂载到 /logs")
    parser.add_argument("--query-timeout", default="30s",
                        help="单请求语句集最长执行时长（默认 30s，0 禁用）。备份写围栏沉降窗口依据。")
    parser.add_argument("--transaction-timeout", default="30s",
                        help="单事务最长执行时长（默认 30s，0 禁用）。备份写围栏沉降窗口依据。")
    parser.add_argument("--write-fence-drain", choices=("true", "false"), default=DEFAULT_WRITE_FENCE_DRAIN,
                        help="默认 true。关闭前须保持排空开启、停止业务写入并完成全库 REBUILD QUOTA。"
                             "完成后显式传 --write-fence-drain false。")
    args = parser.parse_args()
    try:
        print(render(**vars(args)), end="")
    except (ValueError, OSError) as error:
        parser.error(str(error))


if __name__ == "__main__":
    main()
