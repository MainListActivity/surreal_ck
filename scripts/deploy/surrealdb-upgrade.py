#!/usr/bin/env python3
"""通过导出/导入升级公司 fork；旧 RocksDB 目录不交给新 binary。"""

import argparse
import base64
import fcntl
import hashlib
import http.client
import json
import os
from pathlib import Path
import platform
import re
import runpy
import shlex
import shutil
import socket
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request


SOURCE = "3.3.0-native-quota.1"
TARGET = "4.0.1-native-quota.1"
# 稳态（备份 / 迁移导出）接受的 fork 发布，须与 shared/src/native-quota/compatibility.ts 的 compatibleForkReleases 一致（测试会核对）
COMPATIBLE_RELEASES = ("4.0.1-native-quota.1", "4.0.1-native-quota.2", "4.0.1-native-quota.3", "4.0.1-native-quota.4", "4.0.1-native-quota.5", "4.0.1-native-quota.6")
CONFIRMATION = "UPGRADE 3.3 TO 4.0"
SERVICE = "surrealdb.service"
ORIGIN = "surreal-ck-hono.service"
CONTAINER = "surrealdb"
PODMAN = "/usr/bin/podman"
ENV_FILE = Path("/etc/surrealdb/surrealdb.env")
DATA = Path("/home/ubuntu/surreal_ck/data-native")
BACKUPS = Path("/home/ubuntu/surreal_ck/backups")
SOURCE_IMAGE = "ghcr.io/mainlistactivity/surrealdb-native-quota@sha256:4873ac9db79f91196f2b5e6129263d660700fcbfad0c5e1d90595bd3d384dcf8"
UNIT = Path("/etc/systemd/system/surrealdb.service")
DROPIN = Path("/etc/systemd/system/surrealdb.service.d/90-sck-upgrade.conf")
LOCK = Path("/run/lock/surrealdb-upgrade.lock")
RELEASES = Path("/opt/surrealdb/releases")
ORIGIN_CONTRACT = Path("/home/ubuntu/surreal_ck/current/shared/src/native-quota/compatibility.ts")


def run(*args, env=None):
    result = subprocess.run(args, capture_output=True, text=True, env=env, check=False)
    if result.returncode:
        # CLI 失败正文可能含查询或认证内容，不传入 CI 日志。
        raise RuntimeError(f"{Path(args[0]).name} failed (exit {result.returncode})")
    return result.stdout.strip()


def digest(path):
    sha = hashlib.sha256()
    with open(path, "rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            sha.update(chunk)
    return sha.hexdigest()


def parse_version(output):
    match = re.search(r"\b(\d+\.\d+\.\d+-native-quota\.\d+)(?:\+|\s|$)", output)
    if not match:
        raise RuntimeError("unrecognized company fork version")
    return match.group(1)


def redact(argv):
    result = []
    private = False
    for value in argv:
        if private:
            result.append("[REDACTED]")
            private = False
        elif value in ("--pass", "--password", "--user", "--username", "-p", "-u"):
            result.append(value)
            private = True
        elif re.match(r"--(?:pass|password|user|username)=", value):
            result.append(value.split("=", 1)[0] + "=[REDACTED]")
        else:
            result.append(value)
    return result


def local_endpoint(argv):
    bind = "127.0.0.1:8000"
    for index, arg in enumerate(argv):
        if arg == "--bind":
            bind = argv[index + 1]
        elif arg.startswith("--bind="):
            bind = arg.split("=", 1)[1]
    if not re.fullmatch(r"(?:127\.0\.0\.1|0\.0\.0\.0|localhost):\d+", bind):
        raise RuntimeError("only a plain IPv4 local HTTP listener is supported")
    return "http://127.0.0.1:" + bind.rsplit(":", 1)[1]


def container_entrypoint(container):
    binary = container.get("Path")
    if not isinstance(binary, str) or not binary.startswith("/"):
        raise RuntimeError("container executable must be absolute")
    return binary


def inspect():
    container = json.loads(run(PODMAN, "inspect", CONTAINER))[0]
    if not container.get("State", {}).get("Running"):
        raise RuntimeError("database container must be running for inspection")
    argv = container["Config"].get("CreateCommand", [])
    database_args = container.get("Args", [])
    engines = [engine for engine in ("rocksdb", "surrealkv") if f"{engine}:/data" in database_args]
    if len(engines) != 1:
        raise RuntimeError("expected one explicit container storage engine at /data")
    mounts = [mount for mount in container.get("Mounts", []) if mount.get("Destination") == "/data"]
    if len(mounts) != 1:
        raise RuntimeError("expected a single container data mount")
    data = Path(mounts[0]["Source"])
    if (data != DATA and not (data.parent == DATA.parent and data.name.startswith("data-native-4.0-"))) or not data.is_dir() or data.is_symlink():
        raise RuntimeError("unexpected container data mount; operator review required")
    image = container.get("ImageName") or container["Config"].get("Image")
    validate_image(image)
    binary = container_entrypoint(container)
    endpoint = local_endpoint(database_args)
    exec_start = run("systemctl", "show", SERVICE, "--property=ExecStart", "--value")
    unit_path = re.search(r"\bpath=([^ ;]+)", exec_start)
    if not unit_path:
        raise RuntimeError("unable to identify systemd ExecStart executable")
    capability = request(endpoint + "/capabilities")
    version_output = run(PODMAN, "exec", CONTAINER, binary, "version")
    report = {
        "service": SERVICE, "systemd_exec_start_path": unit_path[1],
        "running_argv": redact(argv), "binary": binary, "container_image": image,
        "database_args": redact(database_args),
        "storage_engine": engines[0],
        "architecture": platform.machine(),
        "binary_sha256": container_hash(binary), "version": parse_version(version_output), "version_output": version_output,
        "data_directory": str(data), "data_bytes": int(run("du", "-sb", str(data)).split()[0]),
        "free_bytes": shutil.disk_usage(data).free,
        "service_user": "root",
        "capabilities": capability,
    }
    return report, argv, data, endpoint


def container_hash(binary):
    process = subprocess.Popen([PODMAN, "cp", f"{CONTAINER}:{binary}", "-"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    sha = hashlib.sha256()
    found = False
    try:
        with tarfile.open(fileobj=process.stdout, mode="r|") as archive:
            for member in archive:
                if member.isfile():
                    if found:
                        raise RuntimeError("unexpected container binary archive")
                    found = True
                    with archive.extractfile(member) as source:
                        for chunk in iter(lambda: source.read(1024 * 1024), b""):
                            sha.update(chunk)
        if process.wait() != 0 or not found:
            raise RuntimeError("cannot hash the actual container executable")
        return sha.hexdigest()
    finally:
        process.stdout.close()
        if process.poll() is None:
            process.kill()
            process.wait()


def validate_image(image):
    if not isinstance(image, str) or not re.fullmatch(r"ghcr\.io/mainlistactivity/surrealdb-native-quota@sha256:[0-9a-f]{64}", image):
        raise RuntimeError("only a digest-pinned company fork image is supported")


REQUEST_TIMEOUT = 60


def request(url, data=None, headers=None, *, timeout=REQUEST_TIMEOUT):
    endpoint = urllib.parse.urlsplit(url)
    if (endpoint.scheme != "http" or endpoint.hostname != "127.0.0.1"
            or endpoint.username is not None or endpoint.fragment):
        raise RuntimeError("database request requires a loopback HTTP endpoint")
    connection = http.client.HTTPConnection(endpoint.hostname, endpoint.port or 80, timeout=timeout)
    try:
        path = urllib.parse.urlunsplit(("", "", endpoint.path, endpoint.query, ""))
        connection.request("GET" if data is None else "POST", path, body=data, headers=headers or {})
        with connection.getresponse() as response:
            if response.status != 200:
                raise urllib.error.HTTPError(url, response.status, response.reason, response.headers, None)
            return json.load(response)
    finally:
        connection.close()


def trusted_file(path, forbidden=0o022):
    info = path.stat()
    if info.st_uid != 0 or info.st_mode & forbidden or path.is_symlink():
        raise RuntimeError("host configuration and maintenance hooks must be root-owned and not group/world writable")


def host_env(path):
    trusted_file(path, forbidden=0o037)
    values = {}
    for line in path.read_text().splitlines():
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        match = re.fullmatch(r"(?:export\s+)?([A-Z][A-Z0-9_]*)=(.*)", line.strip())
        if not match:
            raise RuntimeError("unsupported host environment file syntax")
        raw = match[2]
        parts = shlex.split(raw, comments=False) if raw.startswith(("'", '"')) else [raw]
        if len(parts) > 1:
            raise RuntimeError("environment values with spaces must be quoted")
        values[match[1]] = parts[0] if parts else ""
    return values


def credentials():
    values = host_env(ENV_FILE)
    user = values.get("SURREAL_USER") or values.get("SURREAL_ROOT_USER")
    password = values.get("SURREAL_PASS") or values.get("SURREAL_ROOT_PASS")
    if not user or not password:
        raise RuntimeError("root credentials missing from existing host surrealdb.env")
    return user, password


def sql_batch(endpoint, auth, statements, namespace=None, database=None, timeout=None):
    if not statements:
        return []
    token = base64.b64encode(":".join(auth).encode()).decode()
    headers = {"Authorization": "Basic " + token, "Accept": "application/json", "Content-Type": "text/plain"}
    if namespace is not None:
        headers["surreal-ns"] = namespace
    if database is not None:
        headers["surreal-db"] = database
    query = ";\n".join(statement.rstrip().removesuffix(";") for statement in statements) + ";"
    # A database's batched scans can exceed the budget of a single statement.
    request_timeout = timeout if timeout is not None else (TRANSFER_TIMEOUT if len(statements) > 1 else REQUEST_TIMEOUT)
    result = request(endpoint + "/sql", query.encode(), headers, timeout=request_timeout)
    if not isinstance(result, list) or len(result) != len(statements) or any(
        not isinstance(entry, dict) or entry.get("status") != "OK" or "result" not in entry
        for entry in result
    ):
        raise RuntimeError("database inventory query failed")
    return [entry["result"] for entry in result]


def sql(endpoint, auth, query, namespace=None, database=None, timeout=None):
    return sql_batch(endpoint, auth, [query], namespace, database, timeout=timeout)[0]


def identifier(name):
    if not re.fullmatch(r"[A-Za-z0-9_]+", name):
        raise RuntimeError("unsupported namespace/database/table identifier; operator review required")
    return "`" + name + "`"


def database_counts(endpoint, auth, namespace, database, tables):
    names = sorted(name for name, definition in tables.items() if " AS SELECT " not in definition.upper())
    statements = [f"SELECT count() AS count FROM {identifier(name)} GROUP ALL;" for name in names]
    counts = sql_batch(endpoint, auth, statements, namespace, database)
    return {name: rows[0]["count"] if rows else 0 for name, rows in zip(names, counts, strict=True)}


def inventory(endpoint, auth):
    result = {}
    for namespace in sorted(sql(endpoint, auth, "INFO FOR ROOT;")["namespaces"]):
        identifier(namespace)
        for database in sorted(sql(endpoint, auth, "INFO FOR NS;", namespace)["databases"]):
            identifier(database)
            tables = sql(endpoint, auth, "INFO FOR DB;", namespace, database)["tables"]
            result[(namespace, database)] = database_counts(endpoint, auth, namespace, database, tables)
    if not result:
        raise RuntimeError("refusing to upgrade an empty/unreadable inventory")
    return result


def switch(contents):
    DROPIN.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=DROPIN.parent, delete=False) as temporary:
        path = Path(temporary.name)
        try:
            temporary.write(contents)
            temporary.close()
            path.replace(DROPIN)
        finally:
            path.unlink(missing_ok=True)
    run("systemctl", "daemon-reload")


def wait_health(endpoint, origin=False, container=None):
    for _ in range(90):
        if container is not None:
            state = container_state(container)
            if state is None or state.get("Running") is not True:
                reason = "OOMKilled" if state and state.get("OOMKilled") else "exited before health became ready"
                raise MaintenanceSafetyError(f"temporary container {container}: {reason}")
        try:
            with urllib.request.urlopen(endpoint + "/health", timeout=5) as response:
                if response.status == 200:
                    if origin:
                        health = json.load(response)
                        if health.get("status") != "ok" or health.get("surrealdb") != "up":
                            continue
                    return
        except OSError:
            pass
        time.sleep(2)
    raise RuntimeError("health check did not become ready")


def validate_capability(capability, engine="rocksdb", releases=(TARGET,)):
    marker = capability.get("storage", {}).get("marker") or {}
    if (capability.get("manifest_revision") != "native-quota-v2.0"
            or capability.get("fork", {}).get("release") not in releases
            or capability.get("fork", {}).get("id") != "mainlistactivity/surrealdb-native-quota"
            or capability.get("storage", {}).get("storage_version") != 32772
            or capability.get("storage", {}).get("ready") is not True
            or capability.get("storage", {}).get("state") != "ready"
            or capability.get("storage", {}).get("migration_required") is not False
            or capability.get("storage", {}).get("backend") != engine
            or capability.get("backend", {}).get("name") != engine
            or capability.get("backend", {}).get("hard_quota_certified") is not True
            or capability.get("backend", {}).get("production") is not True
            or capability.get("backend", {}).get("persistent_restart_certified") is not True
            or capability.get("backend", {}).get("certification_revision") != "native-quota-contract-v1"
            or capability.get("quota", {}).get("contract_major") != 1
            or marker.get("upstream_storage_major") != 4
            or marker.get("minimum_compatible_fork_release") not in releases
            or marker.get("migration_state") != "clean"):
        raise RuntimeError("post-upgrade capability/storage identity mismatch")


def copy_data(source, destination):
    if destination.exists():
        raise RuntimeError("snapshot/recovery destination must be a new path")
    run("cp", "-a", "--reflink=auto", "--", str(source), str(destination))


class MaintenanceSafetyError(RuntimeError):
    pass


def container_state(name):
    result = subprocess.run([PODMAN, "container", "exists", name], capture_output=True, check=False)
    if result.returncode == 1:
        return None
    if result.returncode != 0:
        raise MaintenanceSafetyError("cannot determine container existence")
    state = json.loads(run(PODMAN, "inspect", name))[0].get("State")
    if (not isinstance(state, dict) or not isinstance(state.get("Running"), bool)
            or type(state.get("Pid")) is not int or state["Pid"] < 0
            or not isinstance(state.get("OOMKilled"), bool)):
        raise MaintenanceSafetyError("container exit state is unreadable")
    return state


def temporary_names():
    return [prefix + str(os.getpid()) for prefix in
            ("sck-upgrade-version-", "sck-backend-smoke-", "sck-restore-drill-", "surrealdb-upgrade-check-")]


def running_surreal_pids():
    pids = []
    for process in Path("/proc").iterdir():
        if not process.name.isdigit():
            continue
        try:
            executable = str((process / "exe").readlink()).removesuffix(" (deleted)")
        except (FileNotFoundError, ProcessLookupError):
            continue
        if Path(executable).name in ("surreal", "surreal-upgrade"):
            pids.append(process.name)
    return pids


def assert_database_idle():
    for name in [CONTAINER, *temporary_names()]:
        state = container_state(name)
        if state and (state["Running"] or state["Pid"] != 0):
            raise MaintenanceSafetyError(f"container {name} has not exited; refusing database overlap")
    if running_surreal_pids():
        raise MaintenanceSafetyError("another SurrealDB process remains; refusing database overlap")


def memory_flags(maximum_mib):
    try:
        maximum = int(maximum_mib) * 1024 ** 2
    except (TypeError, ValueError):
        raise MaintenanceSafetyError("invalid SURREAL_UPGRADE_MEMORY_MAX_MIB") from None
    if maximum <= 0:
        raise MaintenanceSafetyError("temporary memory maximum must be positive")
    available = re.search(r"^MemAvailable:\s+(\d+)\s+kB$", Path("/proc/meminfo").read_text(), re.MULTILINE)
    if available is None:
        raise MaintenanceSafetyError("host MemAvailable is unavailable")
    available = int(available[1]) * 1024
    if available < 2 * 1024 ** 3:
        raise MaintenanceSafetyError("host MemAvailable below 2 GiB; refusing temporary container")
    limit = str(min(available * 70 // 100, maximum))
    return ["--memory", limit, "--memory-swap", limit]


def require_new_container(name):
    if container_state(name) is not None:
        raise MaintenanceSafetyError(f"temporary container {name} already exists")


def retire_container(name):
    state = container_state(name)
    if state is None:
        return False
    oom = state.get("OOMKilled") is True
    if state["Running"]:
        run(PODMAN, "stop", "--time", "30", name)
    state = container_state(name)
    if state is None:
        raise MaintenanceSafetyError(f"container {name} disappeared before exit verification")
    if state["Running"] or state["Pid"] != 0:
        raise MaintenanceSafetyError(f"container {name} has not exited; refusing database overlap")
    oom = oom or state.get("OOMKilled") is True
    run(PODMAN, "rm", name)
    return oom


def restore_drill(image, binary, snapshot, destination, auth, before, maximum_mib=6144):
    copy_data(snapshot, destination)
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
    drill_endpoint = f"http://127.0.0.1:{port}"
    name = "sck-restore-drill-" + str(os.getpid())
    assert_database_idle()
    require_new_container(name)
    try:
        run(PODMAN, "run", "--detach", "--name", name, "--user", "0", "--network", "host",
            *memory_flags(maximum_mib), "--env-file", str(ENV_FILE), "-v", f"{destination}:/data", "--entrypoint", binary, image,
            "start", "--bind", f"127.0.0.1:{port}", "rocksdb:/data")
        wait_health(drill_endpoint, container=name)
        if inventory(drill_endpoint, auth) != before:
            raise RuntimeError("restored snapshot row counts differ")
    finally:
        if retire_container(name):
            raise MaintenanceSafetyError(f"temporary container {name}: OOMKilled")


def target_cli(image, name, binary=None, data=None, snapshot=None, maximum_mib=6144):
    command = [PODMAN, "run", "--name", name, "--user", "0", "--network", "none", *memory_flags(maximum_mib)]
    if binary is not None:
        command += ["-v", f"{binary}:/surreal-upgrade:ro", "--entrypoint", "/surreal-upgrade"]
    if data is not None:
        command += ["-v", f"{data}:/data"]
    if snapshot is not None:
        command += ["-v", f"{snapshot}:/snapshot:ro"]
    return [*command, image]


def run_target_cli(image, name, arguments, binary=None, data=None, maximum_mib=6144):
    assert_database_idle()
    require_new_container(name)
    try:
        return run(*target_cli(image, name, binary, data, maximum_mib=maximum_mib), *arguments)
    finally:
        if retire_container(name):
            raise MaintenanceSafetyError(f"temporary container {name}: OOMKilled")


def render_service_dropin(image, data, binary, engine, memory):
    # check 通过 stdin 单文件执行，异地备份也只加载检查和传输逻辑。
    render = runpy.run_path(str(Path(__file__).with_name("render-surrealdb-dropin.py")))["render"]
    # 本流程仅从 3.3 导入新目录到 4.0.1-native-quota.1。排空写入模式从 .4 开始支持。
    return render(image.split("@", 1)[1], f"{engine}:/data", memory=memory, env_file=str(ENV_FILE),
                  data_dir=str(data), binary=str(binary) if binary is not None else None, write_fence_drain="false")


TRANSFER_CHUNK = 1024 * 1024
TRANSFER_TIMEOUT = 1800


def private_file(path):
    stream = open(path, "xb")
    try:
        os.fchmod(stream.fileno(), 0o600)
        if os.geteuid() == 0:
            os.fchown(stream.fileno(), 0, 0)
    except BaseException:
        stream.close()
        raise
    return stream


REDACTED_KEY = b"[REDACTED]"
ACCESS_REWRITE_LIMIT = 1024 * 1024
ACCESS_TOKEN = re.compile(rb"'(?:\\.|[^'\\])*'|\"(?:\\.|[^\"\\])*\"|`(?:\\.|[^`\\])*`|[A-Za-z0-9_]+|[^\s]")
ACCESS_HEADER = re.compile(rb"\s*DEFINE\s+ACCESS\s+(?:(?:OVERWRITE|IF\s+NOT\s+EXISTS)\s+)?"
                           rb"(`[^`]+`|[A-Za-z0-9_]+)\s+ON\s+(?:DATABASE|NAMESPACE|ROOT)\s+TYPE\s+RECORD\b")


class AccessBoundary:
    def __init__(self):
        self.quote = None
        self.escaped = False
        self.pending = None
        self.comment = None
        self.block_depth = 0
        self.block_previous = None
        self.brackets = []
        self.rewrite_safe = True

    def feed(self, chunk):
        for index, value in enumerate(chunk):
            if self.comment == "line":
                if value in (10, 13):
                    self.comment = None
                continue
            if self.comment == "block":
                pair = (self.block_previous, value)
                if pair == (47, 42):
                    self.block_depth += 1
                    self.block_previous = None
                elif pair == (42, 47):
                    self.block_depth -= 1
                    self.block_previous = None
                    if not self.block_depth:
                        self.comment = None
                else:
                    self.block_previous = value
                continue
            if self.quote is not None:
                if self.escaped:
                    self.escaped = False
                elif value == 92:
                    self.escaped = True
                elif value == self.quote:
                    self.quote = None
                continue
            if self.pending is not None:
                pair = (self.pending, value)
                pending = self.pending
                self.pending = None
                if pair in ((45, 45), (47, 47)):
                    self.comment = "line"
                    self.rewrite_safe = False
                    continue
                if pair == (47, 42):
                    self.comment = "block"
                    self.block_depth = 1
                    self.rewrite_safe = False
                    continue
                if pending == 47:
                    self.rewrite_safe = False
            if value in (39, 34, 96):
                self.quote = value
            elif value in (45, 47):
                self.pending = value
            elif value in (40, 91, 123):
                if len(self.brackets) >= 1024:
                    raise RuntimeError("exported access nesting exceeds streaming limit")
                self.brackets.append({40: 41, 91: 93, 123: 125}[value])
            elif value in (41, 93, 125):
                if not self.brackets or self.brackets.pop() != value:
                    raise RuntimeError("unsupported exported access nesting")
            elif value == 59 and not self.brackets:
                return index + 1
        return None


REDACTION_SCAN_TOKENS = re.compile(rb"[\\'\"`]")


class DataRedactionScan:
    """流式扫描非 access 导出内容中的脱敏占位符。

    非 access 的 DEFINE 行是 schema 自有位置：密钥/passhash 子句同样是带引号字符串，
    与字面量无法仅靠词法区分，因此整行严格——任何位置出现占位符都拒绝（fail closed）。
    数据语句（INSERT/UPSERT/RELATE 等）中字符串字面量是用户内容，原样保留；
    字面量之外的占位符没有任何合法来源，仍然拒绝。字符串状态跨 chunk 保持，
    占位符跨 chunk 边界的匹配靠字面量外字节滑动窗口完成。"""

    def __init__(self):
        self.quote = None
        self.skip_byte = False
        self.carry = b""

    def feed_strict(self, chunk):
        if REDACTED_KEY in self.carry + chunk:
            raise RuntimeError("redaction placeholder outside permitted access key clauses")
        self.carry = (self.carry + chunk)[-(len(REDACTED_KEY) - 1):]

    def feed_data(self, chunk):
        pos = 0
        end = len(chunk)
        while pos < end:
            if self.skip_byte:
                pos += 1
                self.skip_byte = False
                continue
            match = REDACTION_SCAN_TOKENS.search(chunk, pos)
            boundary = match.start() if match else end
            if self.quote is None:
                segment = self.carry + chunk[pos:boundary]
                if REDACTED_KEY in segment:
                    raise RuntimeError("redaction placeholder outside permitted access key clauses")
                self.carry = segment[-(len(REDACTED_KEY) - 1):]
                if match is None:
                    return
                byte = chunk[match.start()]
                pos = match.start() + 1
                if byte != 92:
                    self.quote = byte
            else:
                if match is None:
                    return
                byte = chunk[match.start()]
                if byte == 92:
                    if match.start() + 1 >= end:
                        self.skip_byte = True
                    pos = match.start() + 2
                else:
                    if byte == self.quote:
                        self.quote = None
                    pos = match.start() + 1


def transform_access_statement(original, output, first, directory):
    boundary = AccessBoundary()
    header = b""
    tail = b""
    redacted = False
    with tempfile.TemporaryFile(dir=directory) as statement:
        chunk = first
        while True:
            end = boundary.feed(chunk)
            if end is not None and chunk[end:].strip():
                raise RuntimeError("multiple statements in exported access definition")
            statement.write(chunk)
            header += chunk[:max(0, 4096 - len(header))]
            redacted = redacted or REDACTED_KEY in tail + chunk
            tail = chunk[-(len(REDACTED_KEY) - 1):]
            if end is not None:
                break
            chunk = original.readline(TRANSFER_CHUNK)
            if not chunk:
                raise RuntimeError("unterminated exported access definition")
        if redacted:
            if statement.tell() > ACCESS_REWRITE_LIMIT or not boundary.rewrite_safe:
                raise RuntimeError("exported redacted access definition cannot be safely rewritten")
            statement.seek(0)
            transformed, count, record = transform_access_line(statement.read(ACCESS_REWRITE_LIMIT))
            if REDACTED_KEY in transformed:
                raise RuntimeError("redaction placeholder outside permitted access key clauses")
            output.write(transformed)
        else:
            match = ACCESS_HEADER.match(header)
            record = match[1].strip(b"`").decode("utf-8") if match else None
            if record is not None:
                identifier(record)
            count = 0
            statement.seek(0)
            shutil.copyfileobj(statement, output, TRANSFER_CHUNK)
    return count, record, chunk


def transform_access_line(line):
    tokens = list(ACCESS_TOKEN.finditer(line))
    values = [token[0] for token in tokens]
    if values[:2] != [b"DEFINE", b"ACCESS"] or values[-1:] != [b";"]:
        raise RuntimeError("unsupported exported access definition")
    depth = 0
    spans = []
    record = None
    for index, value in enumerate(values):
        if depth == 0:
            if value == b";" and index != len(values) - 1:
                raise RuntimeError("multiple statements in exported access definition")
            if values[index:index + 2] == [b"TYPE", b"RECORD"]:
                name_index = 2
                if values[name_index:name_index + 1] == [b"OVERWRITE"]:
                    name_index += 1
                elif values[name_index:name_index + 3] == [b"IF", b"NOT", b"EXISTS"]:
                    name_index += 3
                record = values[name_index].strip(b"`").decode("utf-8")
                identifier(record)
            end = index
            if values[index:index + 3] == [b"WITH", b"JWT", b"ALGORITHM"]:
                if (values[index + 3:index + 4] in ([b"HS256"], [b"HS384"], [b"HS512"])
                        and values[index + 4:index + 5] == [b"KEY"]):
                    end = index + 5
            elif values[index:index + 3] == [b"WITH", b"ISSUER", b"KEY"]:
                end = index + 3
            if end != index and values[end:end + 1] in ([b"'[REDACTED]'"], [b'"[REDACTED]"']):
                last = end
                if values[end + 1:end + 2] == [b"ALGORITHM"]:
                    if values[end + 2:end + 3] not in ([b"HS256"], [b"HS384"], [b"HS512"]):
                        raise RuntimeError("unsupported redacted issuer algorithm")
                    last = end + 2
                spans.append((tokens[index].start(), tokens[last].end()))
        if value in (b"{", b"(", b"["):
            depth += 1
        elif value in (b"}", b")", b"]"):
            depth -= 1
        if depth < 0:
            raise RuntimeError("unsupported exported access nesting")
    if depth:
        raise RuntimeError("multiline exported access definition refused")
    for start, end in reversed(spans):
        line = line[:start] + line[end:]
    return line, len(spans), record


def transform_export(source, destination):
    replacements = 0
    records = []
    start_of_line = True
    strict_schema = False
    scan = DataRedactionScan()
    with open(source, "rb") as original, private_file(destination) as output:
        while chunk := original.readline(TRANSFER_CHUNK):
            if start_of_line and chunk.lstrip().startswith(b"DEFINE ACCESS "):
                count, record, chunk = transform_access_statement(original, output, chunk, destination.parent)
                replacements += count
                if record is not None:
                    records.append(record)
                start_of_line = chunk.endswith(b"\n")
                strict_schema = False
                continue
            if start_of_line:
                strict_schema = chunk.lstrip().startswith(b"DEFINE ")
            if strict_schema:
                scan.feed_strict(chunk)
            else:
                scan.feed_data(chunk)
            output.write(chunk)
            start_of_line = chunk.endswith(b"\n")
    return {"replacements": replacements, "record_accesses": records}


def validate_record_accesses(endpoint, auth, namespace, database, expected):
    accesses = sql(endpoint, auth, "INFO FOR DB;", namespace, database).get("accesses")
    if not isinstance(accesses, dict):
        raise RuntimeError("trial access catalog missing")
    for name in expected:
        definition = accesses.get(name)
        if not isinstance(definition, str) or transform_access_line((definition.rstrip(";") + ";").encode())[2] != name:
            raise RuntimeError("trial RECORD access definition missing or changed")


def http_transfer(endpoint, auth, namespace, database, path, importing=False):
    url = urllib.parse.urlsplit(endpoint)
    if (url.scheme != "http" or url.hostname != "127.0.0.1" or url.username is not None
            or url.path not in ("", "/") or url.query or url.fragment):
        raise RuntimeError("database transfer requires a loopback HTTP endpoint")
    operation = "import" if importing else "export"
    suffix = ".import.stderr.log" if importing else ".stderr.log"
    headers = {"Authorization": "Basic " + base64.b64encode(":".join(auth).encode()).decode(),
               "surreal-ns": namespace, "surreal-db": database, "Accept": "application/octet-stream"}
    connection = http.client.HTTPConnection(url.hostname, url.port or 80, timeout=TRANSFER_TIMEOUT,
                                             blocksize=TRANSFER_CHUNK)
    with private_file(path.with_name(path.name + suffix)) as errors:
        try:
            if importing:
                headers.update({"Content-Type": "application/octet-stream", "Content-Length": str(path.stat().st_size)})
                with open(path, "rb") as source:
                    connection.request("POST", "/import", body=source, headers=headers)
                destination = errors
            else:
                connection.request("GET", "/export", headers=headers)
                destination = private_file(path)
            response = None
            try:
                response = connection.getresponse()
                errors.write(f"HTTP {response.status}\n".encode())
                length = response.getheader("Content-Length")
                count = 0
                valid_dump = True
                while chunk := response.read(TRANSFER_CHUNK):
                    if not importing and count == 0:
                        valid_dump = chunk.lstrip().startswith(b"--")
                    (destination if response.status == 200 and valid_dump else errors).write(chunk)
                    count += len(chunk)
                if length is not None and count != int(length):
                    raise RuntimeError("incomplete HTTP response")
                if response.status != 200 or (count != 0 if importing else not count or not valid_dump):
                    raise RuntimeError("HTTP status or response body rejected")
            finally:
                if response is not None:
                    response.close()
                if not importing:
                    destination.close()
        except Exception as error:
            errors.write(("\n" + type(error).__name__ + ": " + str(error)).encode())
            raise RuntimeError(f"database HTTP {operation} failed; inspect protected backup log") from None
        finally:
            connection.close()


def export_database(endpoint, auth, namespace, database, output):
    http_transfer(endpoint, auth, namespace, database, output)


def iter_statements(path, chunk_bytes=1024 * 1024):
    """逐字节保留的流式分句：全部产出块拼接后与原文件逐字节一致——不删注释、
    不删空行、不改写任何字节。分号只在深度 0 且不在字符串/标识符/注释内时切分。

    词法（导出格式实证对齐）：
    - 单引号/双引号字符串，\\ 转义下一个字节
    - 反引号标识符：`a;b` 整体是标识符
    - ⟨⟩ 记录 ID 括号（UTF-8 三字节）：内部一律字面，含引号分号
    - -- 与 // 行注释、/* */ 块注释——内容原样保留在语句流里，只影响分号判定
    每条产出含其终止分号；文件末尾无分号的余量作为最后一条产出。"""
    angle_open = "⟨".encode("utf-8")
    angle_close = "⟩".encode("utf-8")
    buf = bytearray()
    start = 0        # 当前语句在 buf 里的起始偏移
    pos = 0          # 扫描位置
    depth = 0
    state = "normal"  # normal | sq | dq | backtick | angle | line_comment | block_comment
    escape = False

    def scan(eof):
        """扫描 buf[pos:]，返回（语句列表, 扫描到的安全位置）。非 eof 时末尾留 3 字节 lookahead。"""
        nonlocal pos, depth, state, escape, start
        out = []
        limit = len(buf) if eof else max(pos, len(buf) - 3)
        while pos < limit:
            ch = buf[pos]
            if state in ("sq", "dq"):
                if escape:
                    escape = False
                elif ch == 0x5C:  # backslash
                    escape = True
                elif (state == "sq" and ch == 0x27) or (state == "dq" and ch == 0x22):
                    state = "normal"
                pos += 1
                continue
            if state == "backtick":
                if ch == 0x60:
                    state = "normal"
                pos += 1
                continue
            if state == "angle":
                if buf[pos:pos + 3] == angle_close:
                    state = "normal"
                    pos += 3
                else:
                    pos += 1
                continue
            if state == "line_comment":
                if ch == 0x0A:
                    state = "normal"
                pos += 1
                continue
            if state == "block_comment":
                if ch == 0x2A and pos + 1 < len(buf) and buf[pos + 1] == 0x2F:
                    state = "normal"
                    pos += 2
                else:
                    pos += 1
                continue
            # normal
            if buf[pos:pos + 3] == angle_open:
                state = "angle"
                pos += 3
                continue
            if ch == 0x27:
                state = "sq"
                pos += 1
                continue
            if ch == 0x22:
                state = "dq"
                pos += 1
                continue
            if ch == 0x60:
                state = "backtick"
                pos += 1
                continue
            if ch == 0x2D and pos + 1 < len(buf) and buf[pos + 1] == 0x2D:
                state = "line_comment"
                pos += 2
                continue
            if ch == 0x2F and pos + 1 < len(buf) and buf[pos + 1] == 0x2F:
                state = "line_comment"
                pos += 2
                continue
            if ch == 0x2F and pos + 1 < len(buf) and buf[pos + 1] == 0x2A:
                state = "block_comment"
                pos += 2
                continue
            if ch in (0x5B, 0x7B):  # [ {
                depth += 1
            elif ch in (0x5D, 0x7D):  # ] }
                depth -= 1
            if ch == 0x3B and depth == 0:  # ;
                out.append(bytes(buf[start:pos + 1]))
                start = pos + 1
            pos += 1
        return out

    with open(path, "rb") as f:
        while True:
            chunk = f.read(chunk_bytes)
            if not chunk:
                break
            buf += chunk
            for stmt in scan(eof=False):
                yield stmt
            # 已产出部分丢弃，控制内存
            if start > 0:
                del buf[:start]
                pos -= start
                start = 0
    for stmt in scan(eof=True):
        yield stmt
    if start < len(buf):
        yield bytes(buf[start:])

def import_database_chunked(endpoint, auth, namespace, database, source,
                            chunk_bytes=20 * 1024 * 1024, state_path=None, progress=None):
    """分块导入：按语句边界切 ~20MB 一块，保持文件原序（DEFINE 在前、数据在后），
    每块独立 /import 并确认成功；失败可凭 state 文件从断点续传。

    背景：单发 300MB 级 /import 会死锁（132MB 处 TCP 冻结、线程全睡、CPU 零消耗，
    34MB 则正常）——真实恢复不能依赖一次传完。分块后每块独立事务规模有界。
    state 文件记录已确认完成的语句数；续传时按语句计数跳过前段（语句边界对齐，精确无重叠）。
    """
    source = Path(source)
    done_stmts = 0
    if state_path is not None and Path(state_path).exists():
        try:
            done_stmts = json.loads(Path(state_path).read_text()).get("done_stmts", 0)
        except Exception:
            done_stmts = 0
    total = source.stat().st_size
    chunk_dir = source.parent
    stmts = iter_statements(source)
    index = 0
    chunk_index = 0
    pending = bytearray()
    started = time.time()

    def flush_chunk(body, seq):
        part = chunk_dir / f".chunked-import-{os.getpid()}-{seq}.surql"
        part.write_bytes(b"OPTION IMPORT;\n" + body)
        logname = chunk_dir / (part.name + ".import.stderr.log")
        try:
            try:
                http_transfer(endpoint, auth, namespace, database, part, importing=True)
            except Exception:
                # 失败块的服务端错误日志是定位唯一素材——保留到源文件旁
                # （调用方脱敏提取后决定去向），不要随清理消失
                if logname.exists():
                    preserved = chunk_dir / (source.name + ".import.stderr.log")
                    try:
                        preserved.unlink(missing_ok=True)
                        logname.rename(preserved)
                    except Exception:
                        pass
                raise
        finally:
            part.unlink(missing_ok=True)
            # http_transfer 的错误日志排他创建——逐块清掉避免影响下一块
            logname.unlink(missing_ok=True)

    for stmt in stmts:
        # /import 流要求且只要求首条是 OPTION IMPORT——流内再出现即 400。
        # 逐块统一由 flush_chunk 前缀恰好一条，流里的全部剥掉。
        # 逐字节保留分句后语句带原始空白、前导注释与分号——剥掉前导
        # 空白/行注释/块注释再归一化比对（注释与语句同处一个产出块）。
        stripped = re.sub(rb"^(?:\s|--[^\n]*\n|//[^\n]*\n|/\*.*?\*/)*", b"", stmt, flags=re.DOTALL)
        if stripped.strip().rstrip(b";").strip() == b"OPTION IMPORT":
            continue
        # 纯空白碎片（只出现在文件末尾）不计数不发送——index 只跟踪真实语句，
        # 分词确定性保证断点续传一致
        if not stmt.strip():
            continue
        if index < done_stmts:
            index += 1
            continue
        # 单条语句超块容：单独成块（必须能进，否则永远卡死——报错而非静默）
        if len(pending) + len(stmt) + 2 > chunk_bytes and pending:
            flush_chunk(bytes(pending), chunk_index)
            chunk_index += 1
            done_stmts = index
            if state_path is not None:
                Path(state_path).write_text(json.dumps({"done_stmts": done_stmts, "size": total}))
            if progress:
                progress({"chunk": chunk_index, "stmts": done_stmts})
            pending = bytearray()
        # 语句字节原样拼接（含终止分号与原始空白）——内容与源导出逐字节一致
        pending += stmt
        index += 1
    if pending:
        flush_chunk(bytes(pending), chunk_index)
        chunk_index += 1
        done_stmts = index
        if state_path is not None:
            Path(state_path).write_text(json.dumps({"done_stmts": done_stmts, "size": total}))
    if state_path is not None:
        # 全部完成——状态文件留档供耗时/断点审计，调用方决定是否删
        Path(state_path).write_text(json.dumps({"done_stmts": done_stmts, "size": total, "completed": True}))
    return {"chunks": chunk_index, "statements": done_stmts, "seconds": round(time.time() - started, 1)}


def import_database(endpoint, auth, namespace, database, source):
    sql(endpoint, auth, f"DEFINE NAMESPACE IF NOT EXISTS {identifier(namespace)};")
    sql(endpoint, auth, f"DEFINE DATABASE IF NOT EXISTS {identifier(database)};", namespace)
    sql(endpoint, auth, "ALTER DATABASE COMPATIBILITY 3;", namespace, database)
    import_database_chunked(endpoint, auth, namespace, database, source)


def restore_unit(backup):
    previous = backup / f"{DROPIN.name}.bak"
    if previous.exists():
        shutil.copy2(previous, DROPIN)
    elif DROPIN.exists():
        DROPIN.unlink()
    run("systemctl", "daemon-reload")


def upgrade(args):
    if args.confirmation != CONFIRMATION or not args.approval_ref.strip():
        raise RuntimeError("upgrade requires exact typed confirmation and approval reference")
    if args.storage_engine not in ("rocksdb", "surrealkv"):
        raise RuntimeError("unsupported target storage engine")
    candidate = None
    if args.image:
        validate_image(args.image)
        receipt = json.loads(Path(args.receipt).read_text())
        if (receipt.get("stage") != "production" or receipt.get("candidate", {}).get("reference") != args.image
                or receipt.get("candidate", {}).get("release") != TARGET):
            raise RuntimeError("runner-verified production receipt does not match target image")
    else:
        candidate = Path(args.binary).resolve(strict=True)
        if digest(candidate) != args.sha256:
            raise RuntimeError("staged binary checksum mismatch")
    with open(LOCK, "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return upgrade_locked(args, candidate)


def upgrade_locked(args, candidate):
    report, argv, data, endpoint = inspect()
    if report["version"] == TARGET:
        validate_capability(report["capabilities"], args.storage_engine)
        return {"state": "already_target", "inspection": report}
    if report["version"] != SOURCE:
        raise RuntimeError("only the exact 3.3 native-quota release may be upgraded")
    if report["systemd_exec_start_path"] != PODMAN or report["container_image"] != SOURCE_IMAGE or report["storage_engine"] != "rocksdb":
        raise RuntimeError("unexpected source Podman unit/image; operator review required")
    if report["architecture"] not in ("aarch64", "arm64"):
        raise RuntimeError("this production maintenance path requires the ARM64 host")
    auth = credentials()
    config = host_env(Path("/etc/surreal-ck/surrealdb-upgrade.env"))
    fence = Path(config.get("SURREAL_UPGRADE_FENCE", ""))
    unfence = Path(config.get("SURREAL_UPGRADE_UNFENCE", ""))
    for hook in (fence, unfence):
        if not hook.is_absolute() or not hook.is_file():
            raise RuntimeError("root-owned maintenance fence/unfence executable paths are required")
        trusted_file(hook)
    if not args.defer_origin_start:
        current_contract = ORIGIN_CONTRACT.read_text()
        if f'forkRelease: "{TARGET}"' not in current_contract:
            raise RuntimeError("stage the compatible origin release before upgrading the database")
    if report["free_bytes"] < report["data_bytes"] * 4 + 1024 ** 3:
        raise RuntimeError("insufficient disk for exports, snapshot and recovery copy")
    stamp = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime())
    target_data = DATA.parent / ("data-native-4.0-" + stamp)
    target_binary = RELEASES / TARGET / "surreal"
    image = args.image or report["container_image"]
    mounted_binary = None if args.image else target_binary
    service_dropin = render_service_dropin(image, target_data, mounted_binary, args.storage_engine,
                                          config.get("SURREAL_UPGRADE_SERVICE_MEMORY", "6144m"))
    if not BACKUPS.is_dir():
        raise RuntimeError("expected existing host backups directory")
    backup = BACKUPS / ("surrealdb-" + stamp)
    backup.mkdir(mode=0o700)
    snapshot = backup / "snapshot"
    if args.image:
        run(PODMAN, "pull", args.image)
    else:
        target_binary.parent.mkdir(parents=True, exist_ok=True, mode=0o755)
        for directory in [target_binary.parent, target_binary.parent.parent, target_binary.parent.parent.parent]:
            trusted_file(directory)
            directory.chmod(0o755)
        if target_binary.exists() and digest(target_binary) != args.sha256:
            raise RuntimeError("versioned target binary already exists with different bytes")
        if not target_binary.exists():
            shutil.copy2(candidate, target_binary)
            target_binary.chmod(0o755)
    shutil.copy2(UNIT, backup / "surrealdb.service.original")
    if DROPIN.exists():
        shutil.copy2(DROPIN, backup / f"{DROPIN.name}.bak")
    (backup / "inspection.json").write_text(json.dumps(report, indent=2))
    fenced = False
    stopped = False
    database_stopped = False
    trial_started = False
    released = False
    trial = "surrealdb-upgrade-check-" + str(os.getpid())
    try:
        fenced = True
        run(str(fence))
        run("systemctl", "stop", ORIGIN)
        stopped = True
        before = inventory(endpoint, auth)
        (backup / "before.json").write_text(json.dumps([
            {"namespace": ns, "database": db, "tables": tables}
            for (ns, db), tables in before.items()
        ], indent=2))
        checksums = []
        access_transforms = {}
        for namespace, database in before:
            output = backup / f"{namespace}--{database}.surql"
            export_database(endpoint, auth, namespace, database, output)
            output.chmod(0o600)
            checksums.append(digest(output) + "  " + output.name)
            transformed = backup / f"{namespace}--{database}.import.surql"
            access_transforms[(namespace, database)] = transform_export(output, transformed)
            checksums.append(digest(transformed) + "  " + transformed.name)
        with private_file(backup / "access-transforms.json") as summary:
            summary.write(json.dumps([{"namespace": ns, "database": db, **details}
                                      for (ns, db), details in access_transforms.items()], indent=2).encode())
        (backup / "SHA256SUMS").write_text("\n".join(checksums) + "\n")
        if inventory(endpoint, auth) != before:
            raise RuntimeError("row counts changed under maintenance fence")
        database_stopped = True
        run("systemctl", "stop", SERVICE)
        assert_database_idle()
        maximum_mib = config.get("SURREAL_UPGRADE_MEMORY_MAX_MIB", "6144")
        if parse_version(run_target_cli(image, temporary_names()[0], ["version"], mounted_binary,
                                        maximum_mib=maximum_mib)) != TARGET:
            raise RuntimeError("target container/binary version differs")
        smoke = backup / "backend-smoke"
        smoke.mkdir()
        run_target_cli(image, temporary_names()[1], ["datastore", "status", f"{args.storage_engine}:/data"],
                       mounted_binary, smoke, maximum_mib=maximum_mib)
        copy_data(data, snapshot)
        restore_drill(report["container_image"], report["binary"], snapshot, backup / "restore-drill", auth, before,
                      maximum_mib=maximum_mib)
        target_data.mkdir(mode=0o700)
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            port = listener.getsockname()[1]
        trial_endpoint = f"http://127.0.0.1:{port}"
        assert_database_idle()
        require_new_container(trial)
        command = [PODMAN, "run", "--detach", "--name", trial, "--user", "0", "--network", "host", *memory_flags(maximum_mib),
                   "--env-file", str(ENV_FILE), "-v", f"{target_data}:/data"]
        if mounted_binary is not None:
            command += ["-v", f"{mounted_binary}:/surreal-upgrade:ro", "--entrypoint", "/surreal-upgrade"]
        trial_started = True
        run(*command, image, "start", "--bind", f"127.0.0.1:{port}", "--allow-all", f"{args.storage_engine}:/data")
        wait_health(trial_endpoint, container=trial)
        # backend 认证在导入和切换前再核验，不能把支持打开误认为生产认证通过。
        validate_capability(request(trial_endpoint + "/capabilities"), args.storage_engine)
        for namespace, database in before:
            import_database(trial_endpoint, auth, namespace, database,
                            backup / f"{namespace}--{database}.import.surql")
            validate_record_accesses(trial_endpoint, auth, namespace, database,
                                     access_transforms[(namespace, database)]["record_accesses"])
        if inventory(trial_endpoint, auth) != before:
            raise RuntimeError("imported row counts differ")
        if retire_container(trial):
            trial_started = False
            raise MaintenanceSafetyError(f"temporary container {trial}: OOMKilled")
        trial_started = False
        assert_database_idle()
        switch(service_dropin)
        run("systemctl", "start", SERVICE)
        wait_health(endpoint)
        observed, _, _, _ = inspect()
        if (observed["version"] != TARGET or observed["container_image"] != image
                or (mounted_binary is not None and observed["binary_sha256"] != args.sha256)):
            raise RuntimeError("running binary differs from verified target")
        validate_capability(observed["capabilities"], args.storage_engine)
        if inventory(endpoint, auth) != before:
            raise RuntimeError("post-upgrade row counts differ")
        if args.defer_origin_start:
            return {"state": "database_ready_origin_stopped", "approval_ref": args.approval_ref,
                    "write_fence": "retained", "backup": str(backup), "inspection": observed}
        run("systemctl", "start", ORIGIN)
        wait_health("http://127.0.0.1:8080", origin=True)
        released = True
        run(str(unfence))
        return {"state": "healthy", "approval_ref": args.approval_ref, "backup": str(backup), "inspection": observed}
    except BaseException as error:
        if stopped:
            run("systemctl", "stop", ORIGIN)
        if trial_started:
            if retire_container(trial):
                error = MaintenanceSafetyError(f"temporary container {trial}: OOMKilled")
        if database_stopped and not released:
            run("systemctl", "stop", SERVICE)
            assert_database_idle()
            restore_unit(backup)
            run("systemctl", "start", SERVICE)
            wait_health(endpoint)
        if released:
            run(str(fence))
        # 围栏保持开启；旧 origin 可能已与目标契约绑定，不自动重启或开放写入。
        reason = f"; {error}" if isinstance(error, MaintenanceSafetyError) else ""
        raise RuntimeError(f"upgrade failed; maintenance fence retained={fenced}{reason}; inspect host backup {backup}") from None


def public_report(mode, result):
    """公开边界：从枚举重新构造，不转发主机字段、异常或字符串原文。"""
    state = "inspected" if mode == "check" else result["state"]
    allowed = ("inspected",) if mode == "check" else ("already_target", "database_ready_origin_stopped", "healthy")
    if state not in allowed:
        raise ValueError("unrecognized maintenance state")
    inspected = result if mode == "check" else result["inspection"]
    version = inspected["version"]
    if not isinstance(version, str) or not re.fullmatch(r"[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}-native-quota\.[0-9]{1,3}", version):
        raise ValueError("unrecognized maintenance version")
    return {"stage": mode, "status": state, "version": version}


def project_wire(mode, wire):
    """runner 单独验证主机协议，再构造 summary/artifact。"""
    if set(wire) != {"stage", "status", "version"} or wire["stage"] != mode:
        raise ValueError("invalid maintenance receipt")
    inspected = {"version": wire["version"]}
    result = inspected if mode == "check" else {"state": wire["status"], "inspection": inspected}
    public = public_report(mode, result)
    if public != wire:
        raise ValueError("invalid maintenance receipt")
    return public


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=["check", "upgrade"])
    parser.add_argument("--binary")
    parser.add_argument("--sha256")
    parser.add_argument("--image", default="")
    parser.add_argument("--receipt")
    parser.add_argument("--storage-engine", choices=["rocksdb", "surrealkv"], default="surrealkv")
    parser.add_argument("--defer-origin-start", action="store_true")
    parser.add_argument("--approval-ref", required=True)
    parser.add_argument("--confirmation", default="")
    args = parser.parse_args()
    os.umask(0o077)
    result = inspect()[0] if args.mode == "check" else upgrade(args)
    print(json.dumps(public_report(args.mode, result)))


if __name__ == "__main__":
    try:
        if sys.argv[1:2] == ["public-receipt"]:
            if sys.argv[2:] not in (["check"], ["upgrade"]):
                raise ValueError("bad stage")
            wire = sys.stdin.buffer.read(4097)
            if len(wire) > 4096:
                raise ValueError("oversize receipt")
            print(json.dumps(project_wire(sys.argv[2], json.loads(wire))))
        else:
            main()
    except Exception:
        print("stage=maintenance status=failed", file=sys.stderr)
        sys.exit(1)
