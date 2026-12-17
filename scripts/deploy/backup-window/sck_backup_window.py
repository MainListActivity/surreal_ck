#!/usr/bin/python3 -I
"""备份窗口编排：在不停止 caddy/hono 的前提下建立写围栏执行每日备份。

不变量（导出一致性）：备份逻辑导出期间数据库不得有任何写入提交，否则归档是跨表/
跨库撕裂的混合时点。围栏覆盖全部写入路径：

1. hono 应用写：标记文件 `/etc/surreal-ck/maintenance-fence.active`（先于一切创建）。
   hono SDK 层写围栏在 2 秒内拾取，写方法/写语句以 MaintenanceFencedError 拒绝
   （503+Retry-After），读路径原样服务——这是不停机的关键。
2. 浏览器直连 DB（WSS/HTTP 经 caddy 反代）：caddy 配置把
   data.maplayer.top 的最终数据库代理替换为 `respond 503`（带 Retry-After），
   caddy 本身不停——匿名/静态流量零影响。直连 reverse_proxy 与 import 蓝绿
   上游片段两种配置形态都支持，数据库端口从生效配置（或片段）解析。
   reload 前取 caddy→db 连接快照，reload 后销毁快照成员并校验其全部消失
   （快照之外的新连接按构造只能来自环回入口的本机组件，是合法读路径）；
   30 秒不清空则围栏失败、备份不执行（fail-closed）。
3. 直连 8000 的公网写入：IPv4/IPv6 INPUT DROP（comment 固定
   `surreal-ck-backup-window-8000`），规则同时阻断既有连接的数据包。
4. sck-owner-* 服务（未经 SDK 写围栏覆盖的写入者）：停止并记录，unfence 时恢复。
   它们不对公众服务，停止无用户可见影响。

窗口缩短：备份命令以 `--notify-export-complete <标记>` 调用；导出与一致性复核
完成即写标记，编排器看到标记立即解除围栏——加密与 R2 上传在围栏外继续。
`run` 输出 JSON 计时回执（fence_on/export_done/unfenced/backup_done 四个单调秒点），
作为窗口时长前后对比证据。

任何一步失败：fence 失败即回滚已做步骤且不执行备份；run 的 finally 保证 unfence
被尝试；状态文件使崩溃/重启后的手工 `unfence` 幂等可恢复。
"""

import argparse
import base64
import fcntl
import ipaddress
import json
import os
from pathlib import Path
import re
import signal
import socket
import ssl
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from collections import namedtuple

CADDYFILE = Path("/etc/caddy/Caddyfile")
FIREWALLS = ("/usr/sbin/iptables", "/usr/sbin/ip6tables")
RULE = ("-p", "tcp", "--dport", "8000", "!", "-i", "lo", "-j", "DROP",
        "-m", "comment", "--comment", "surreal-ck-backup-window-8000")
SS = "/usr/bin/ss"
SYSTEMCTL = "/usr/bin/systemctl"
CADDY = "/usr/bin/caddy"
FLAG_FILE = Path("/etc/surreal-ck/maintenance-fence.active")
RETRY_AFTER = "120"
DB_SITE = "data.maplayer.top"
STATE_DIR = Path("/var/lib/surreal-ck/backup-window")
OWNER_UNIT_GLOB = "sck-owner-*"

Token = namedtuple("Token", "value start end literal")


def tokens(source):
    result = []
    i = 0
    while i < len(source):
        if source[i].isspace():
            i += 1
        elif source[i] == "#":
            end = source.find("\n", i)
            i = len(source) if end < 0 else end
        elif source[i] in ('"', "`"):
            start, quote = i, source[i]
            i += 1
            while i < len(source) and source[i] != quote:
                i += 2 if source[i] == "\\" and quote == '"' else 1
            if i >= len(source):
                raise RuntimeError("unterminated Caddyfile string")
            i += 1
            result.append(Token(source[start:i], start, i, True))
        else:
            start = i
            while i < len(source) and not source[i].isspace() and source[i] != "#":
                i += 1
            value = source[start:i]
            if value.startswith("<<"):
                raise RuntimeError("Caddyfile heredoc requires operator review")
            result.append(Token(value, start, i, False))
    return result


def _parse_caddyfile(source):
    """tokens + 块配对/父级索引。结构不符即拒绝，不猜测配置。"""
    items = tokens(source)
    stack, pairs, parents = [], {}, {}
    for i, token in enumerate(items):
        parents[i] = stack[-1] if stack else None
        if not token.literal and token.value == "{":
            stack.append(i)
        elif not token.literal and token.value == "}":
            if not stack:
                raise RuntimeError("unbalanced Caddyfile")
            pairs[stack.pop()] = i
    if stack:
        raise RuntimeError("unbalanced Caddyfile")

    def header(index):
        start = source.rfind("\n", 0, items[index].start) + 1
        return [i for i in range(index) if items[i].start >= start]

    def args(index):
        return [items[i].value for i in header(index)]

    return items, pairs, parents, header, args


def _fallback_handle(source):
    """data.maplayer.top 站点最终未匹配 handle 的块索引与解析上下文。"""
    items, pairs, parents, header, args = _parse_caddyfile(source)
    sites = [i for i in pairs if parents[i] is None and args(i) == [DB_SITE]]
    if len(sites) != 1:
        raise RuntimeError(f"expected exactly one explicit {DB_SITE} site")
    handles = [i for i in pairs if parents[i] == sites[0] and header(i)
               and items[header(i)[0]].value in ("handle", "handle_path")]
    fallback = [i for i in handles if args(i) == ["handle"]]
    if len(fallback) != 1 or fallback[0] != max(handles):
        raise RuntimeError("expected exactly one final unmatched handle")
    return fallback[0], items, pairs, parents, header


def _loopback_port(value):
    """`127.0.0.1:PORT` 或 `[::1]:PORT` 的端口号；其他形态拒绝。"""
    match = re.fullmatch(r"(?:127\.0\.0\.1|\[::1\]):(\d+)", value)
    if not match:
        return None
    return int(match.group(1))


def _snippet_proxy_port(path):
    """蓝绿上游片段文件的数据库端口。文件必须恰有一行
    `reverse_proxy 127.0.0.1:PORT`（允许 stream_close_delay 等块内指令，
    但不允许第二个上游或任何非 loopback 上游）；其他内容即拒绝。

    只认 loopback 上游是安全不变量的一部分：片段若代理到非 loopback 地址，
    连接销毁与清空校验的语义全部失效——此时数不清，按失败处理。"""
    try:
        text = Path(path).read_text(encoding="utf-8")
    except OSError as error:
        raise RuntimeError(f"db upstream snippet unreadable: {error}")
    items, pairs, parents, header, args = _parse_caddyfile(text)
    proxies = [i for i, token in enumerate(items) if token.value == "reverse_proxy"]
    if len(proxies) != 1:
        raise RuntimeError("db upstream snippet must contain exactly one reverse_proxy")
    proxy = proxies[0]
    if proxy + 1 >= len(items):
        raise RuntimeError("db upstream snippet reverse_proxy missing upstream")
    port = _loopback_port(items[proxy + 1].value)
    if port is None:
        raise RuntimeError("db upstream snippet upstream is not loopback")
    return port


def db_upstream_port(original):
    """公网兜底 handle 当前代理的数据库端口。两种形态都支持：

    改造前：handle 内直连 `reverse_proxy 127.0.0.1:8000`；
    改造后：handle 内 `import <片段文件>`（由蓝绿切流钩子原子重写），
    端口从片段内容解析——import 路径本身不携带端口语义，必须以片段为准。
    结构不符即拒绝：数不清按失败处理。"""
    source = original.decode("utf-8")
    block, items, pairs, parents, header = _fallback_handle(source)
    proxies = [i for i, token in enumerate(items)
               if parents[i] == block and token.value == "reverse_proxy"]
    imports = [i for i, token in enumerate(items)
               if parents[i] == block and token.value == "import"]
    if len(proxies) == 1 and not imports:
        proxy = proxies[0]
        if proxy + 1 >= len(items):
            raise RuntimeError("fallback reverse_proxy missing upstream")
        if items[proxy + 1].value != "127.0.0.1:8000":
            # 直连形态只认生产遗留的 8000：其他直连端口属未知形态，拒绝而非猜测。
            # 蓝绿形态的颜色端口不经直连出现——走 import 片段解析。
            raise RuntimeError("unexpected fallback upstream")
        return 8000
    if len(imports) == 1 and not proxies:
        imp = imports[0]
        line_end = source.find("\n", items[imp].end)
        line_end = len(source) if line_end < 0 else line_end
        arguments = [items[i].value for i in range(imp + 1, len(items))
                     if items[i].start < line_end]
        if len(arguments) != 1 or not arguments[0].startswith("/"):
            raise RuntimeError("fallback import must have exactly one absolute path")
        return _snippet_proxy_port(arguments[0])
    raise RuntimeError("fallback must contain one database reverse_proxy or one import")


def fenced_config(original):
    """把 data.maplayer.top 站点最终 handle 中的数据库代理替换为
    respond 503（带 Retry-After）。直连 reverse_proxy 与 import 片段两种
    形态都支持——替换的是整个 handle 块，形态差异只影响端口解析。
    结构不符即拒绝，不猜测配置。"""
    source = original.decode("utf-8")
    db_upstream_port(original)  # 形态与端口可解析性前置校验；端口值此处不用
    block, items, pairs, parents, header = _fallback_handle(source)
    start = items[header(block)[0]].start
    line = source.rfind("\n", 0, start) + 1
    indent = source[line:start]
    if indent.strip():
        raise RuntimeError("unsupported inline fallback")
    replacement = (
        "handle {\n"
        + indent + "    header Retry-After " + RETRY_AFTER + "\n"
        + indent + "    respond \"database backup maintenance window\" 503\n"
        + indent + "}"
    )
    begin, end = start, items[pairs[block]].end
    return (source[:begin] + replacement + source[end:]).encode("utf-8")


def command(*args, allowed=(0,)):
    result = subprocess.run(
        args, executable=executable(args[0]), capture_output=True, text=True, check=False,
        env={"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "HOME": "/root"}, timeout=60)
    if result.returncode not in allowed:
        raise RuntimeError(f"{Path(args[0]).name} failed (exit {result.returncode}): "
                           f"{result.stderr.strip()[:200]}")
    return result


def executable(path):
    if not os.path.isfile(path) or not os.access(path, os.X_OK):
        raise RuntimeError(f"required executable missing: {path}")
    return path


def atomic_write(path, data):
    """原子替换。目标已存在时保留其 uid/gid/mode——/etc/caddy/Caddyfile 属主
    root:caddy 0640，丢属主会让 caddy 用户读不到配置、下次 reload 全站宕机。"""
    temporary = path.with_name(f".{path.name}.{os.getpid()}")
    with open(temporary, "xb") as stream:
        stream.write(data)
    try:
        stat = path.stat()
    except FileNotFoundError:
        os.chmod(temporary, 0o600)
    else:
        os.chmod(temporary, stat.st_mode & 0o7777)
        try:
            os.chown(temporary, stat.st_uid, stat.st_gid)
        except PermissionError:
            # 非 root 运行时改不了属主；同 uid 写入场景属主天然正确
            if stat.st_uid != os.geteuid():
                raise
    os.replace(temporary, path)


def firewall(enable):
    for binary in FIREWALLS:
        if enable:
            result = command(binary, "--wait", "10", "-C", "INPUT", *RULE, allowed=(0, 1))
            if result.returncode == 1:
                command(binary, "--wait", "10", "-I", "INPUT", "1", *RULE)
        else:
            for _ in range(100):
                result = command(binary, "--wait", "10", "-C", "INPUT", *RULE, allowed=(0, 1))
                if result.returncode == 1:
                    break
                command(binary, "--wait", "10", "-D", "INPUT", *RULE)
            else:
                raise RuntimeError("too many duplicate backup-window firewall rules")


def endpoint(value):
    address, separator, port = value.rpartition(":")
    if not separator or not port.isdigit():
        raise RuntimeError("unrecognized ss endpoint")
    parsed = ipaddress.ip_address(address.strip("[]").split("%", 1)[0])
    mapped = getattr(parsed, "ipv4_mapped", None)
    return mapped or parsed, int(port)


def connections_closed(output, db_port=8000, snapshot=()):
    """db_port 上没有非 loopback 对端，且快照登记的围栏前 caddy→db 连接全部消失。

    快照语义（改造后形态必须）：reload 围栏配置后，公网入口不再产生新的
    caddy→db 上游连接——任何快照之外的新连接只能来自环回入口的本机组件
    （hono/origin/备份自身），是合法读路径，且其写入由数据库写静止屏障
    拒绝，不得销毁也不必等待。数不清按失败处理：快照内连接只要还有一个
    存活即不通过。相同的四元组在窗口内被环回新连接复用概率可忽略
    （loopback 关闭后仍有 TIME_WAIT 占住四元组），即便撞上结果也只是
    fail-closed，安全方向。"""
    wanted = set(snapshot)
    survivors = set()
    for line in output.splitlines():
        fields = line.split()
        if len(fields) < 4 or not fields[0].isdigit() or not fields[1].isdigit():
            raise RuntimeError("unrecognized ss output")
        local, local_port = endpoint(fields[2])
        peer, peer_port = endpoint(fields[3])
        if local_port == db_port and not peer.is_loopback:
            return False
        if (peer_port == db_port and peer.is_loopback and local.is_loopback
                and (str(local), local_port) in wanted):
            survivors.add((str(local), local_port))
    return not survivors


def caddy_db_sockets(output, db_port=8000):
    """ss 输出中 caddy 进程持有的、对端为 loopback:db_port 的客户端 socket。
    只匹配 caddy 进程——hono 与备份自身的 loopback 连接是读路径，绝不能动。"""
    targets = []
    for line in output.splitlines():
        fields = line.split()
        if len(fields) < 4:
            continue
        try:
            local, local_port = endpoint(fields[2])
            peer, peer_port = endpoint(fields[3])
        except (RuntimeError, ValueError):
            continue
        if (peer_port == db_port and peer.is_loopback and local.is_loopback
                and re.search(r'\(\("caddy[^"]*"[,)]', " ".join(fields[4:]))):
            targets.append((str(local), local_port))
    return targets


def snapshot_caddy_db_connections(db_port=8000):
    """围栏 reload 前 caddy→loopback:db_port 客户端 socket 快照（(地址, 端口) 元组集）。

    必须在公网入口围栏 reload 之前取：reload 后公网不再产生新上游，快照之外的
    新连接按构造只可能来自环回入口（本机组件的合法读路径）。快照集是
    「reload 前已存在、可能承载公网流量」的精确全集——销毁与清空校验都以它
    为对象，不靠 socket 特征推断谁是公网连接。"""
    output = command(SS, "-Hntp", "state", "established",
                     f"( dport = :{db_port} )").stdout
    return set(caddy_db_sockets(output, db_port))


def destroy_caddy_db_connections(db_port=8000, snapshot=None):
    """定向销毁快照登记的 caddy→127.0.0.1:db_port 残留 socket（SOCK_DESTROY）。

    为什么必须主动销毁：reload 到围栏配置后，旧配置 transport 的空闲
    keep-alive 连接与被劫持的 WS 长连不会在确定性时间内关闭（实测 caddy
    v2.11.3：WS 约 1 秒关闭，空闲池连接 10 秒以上；生产 30 秒未清空；
    stream_close_delay 形态下钉住的流最长可存续到 delay 期满）。这些连接
    在 reload 前已存在、可能承载公网写——一律销毁是唯一不放宽校验的确定性
    手段。销毁对象严格限于快照成员：reload 后新建的 caddy→db 连接按构造只能
    来自环回入口的本机组件，是合法读路径，销毁会误伤 hono/origin/备份自身。
    仅匹配 caddy 进程持有的客户端 socket，hono loopback 读连接不受影响。
    """
    if snapshot is None:
        snapshot = snapshot_caddy_db_connections(db_port)
    output = command(SS, "-Hntp", "state", "established",
                     f"( dport = :{db_port} )").stdout
    present = set(caddy_db_sockets(output, db_port))
    for address, port in sorted(set(snapshot) & present):
        # ss -K 的退出码不可靠（无权限时报 stderr 仍退出 0）；效果由下轮
        # 扫描验证——verify_connections 的 fail-closed 语义不变。
        command(SS, "-K", "state", "established",
                "src", address, "sport", "=", f":{port}",
                "dst", "127.0.0.1", "dport", "=", f":{db_port}",
                allowed=(0, 1, 2))


def verify_connections(db_port=8000, snapshot=()):
    for attempt in range(30):
        destroy_caddy_db_connections(db_port, snapshot)
        output = command(SS, "-Hntp", "state", "established",
                         f"( sport = :{db_port} or dport = :{db_port} )").stdout
        if connections_closed(output, db_port, snapshot):
            return
        if attempt < 29:
            time.sleep(1)
    raise RuntimeError("database connections remain; backup fence is not verified")


def owner_units():
    """当前加载的 sck-owner-* 服务单元名（模板实例与静态单元都算）。"""
    result = command(SYSTEMCTL, "list-units", "--all", "--type=service", "--no-legend",
                     "--no-pager", OWNER_UNIT_GLOB)
    names = []
    for line in result.stdout.splitlines():
        fields = line.split()
        if fields and re.fullmatch(r"sck-owner-[A-Za-z0-9_.@-]+\.service", fields[0]):
            names.append(fields[0])
    return sorted(set(names))


def state_path(state_dir):
    return state_dir / "state.json"


def write_state(state_dir, state):
    state_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    atomic_write(state_path(state_dir), json.dumps(state).encode())


def read_state(state_dir):
    try:
        return json.loads(state_path(state_dir).read_bytes())
    except (OSError, ValueError):
        return {}


def caddy_runtime_fenced(host=DB_SITE, port=443):
    """运行中 caddy 是否实际以围栏配置服务 data.maplayer.top。

    磁盘 Caddyfile 只是一面之词——reload 失败、手工篡改或回退配置后运行中的
    进程可能仍是未围栏版本。这里对 127.0.0.1:443 发起带 SNI 的真实 TLS 请求，
    端到端验证返回 503 + Retry-After。返回 True/False；无法判定返回 None
    （调用方按 fail-closed 处理）。证书不校验——此处只关心行为不关心身份。
    """
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    try:
        sock = socket.create_connection(("127.0.0.1", port), timeout=5)
        try:
            tls = ctx.wrap_socket(sock, server_hostname=host)
            try:
                tls.sendall(
                    f"GET / HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n".encode())
                response = b""
                while b"\r\n\r\n" not in response and len(response) < 8192:
                    chunk = tls.recv(1024)
                    if not chunk:
                        break
                    response += chunk
            finally:
                tls.close()
        except Exception:
            sock.close()
            raise
    except (OSError, ssl.SSLError):
        return None
    head = response.split(b"\r\n\r\n", 1)[0].decode("latin-1", "replace")
    lines = head.split("\r\n")
    if not lines or " 503" not in lines[0]:
        return False
    headers = {line.split(":", 1)[0].strip().lower(): line.split(":", 1)[1].strip()
               for line in lines[1:] if ":" in line}
    return "retry-after" in headers


def verify_fence_intact(state):
    """fenced=true 状态的逐项复核。返回违规项列表（空=围栏完好）；
    复核本身无法判定时按违规处理（fail-closed）。"""
    violations = []
    flag = Path(state.get("flag_file", str(FLAG_FILE)))
    if state.get("flag") and not flag.exists():
        violations.append("flag-file-missing")
    if state.get("caddy"):
        try:
            content = CADDYFILE.read_bytes()
        except OSError:
            violations.append("caddyfile-unreadable")
        else:
            if b'respond "database backup maintenance window" 503' not in content:
                violations.append("caddyfile-not-fenced")
            else:
                runtime = caddy_runtime_fenced()
                if runtime is False:
                    violations.append("caddy-runtime-not-fenced")
                elif runtime is None:
                    violations.append("caddy-runtime-unknown")
    if state.get("firewall"):
        for binary in FIREWALLS:
            try:
                result = command(binary, "--wait", "10", "-C", "INPUT", *RULE, allowed=(0, 1))
                if result.returncode != 0:
                    violations.append(f"firewall-rule-missing:{Path(binary).name}")
            except RuntimeError:
                violations.append(f"firewall-check-failed:{Path(binary).name}")
    # 复核对象是当前全部 sck-owner-* 服务，而非仅 state 记录的那些：围栏后新
    # 启动的（原先未运行、未入 state）owner 同样是写入者。state.owners 为空
    # （围栏时本无 owner 在跑）也不能跳过——空列表正是误放行入口。
    try:
        units = owner_units()
    except (RuntimeError, OSError):
        violations.append("owner-enumeration-failed")
    else:
        for unit in units:
            result = command(SYSTEMCTL, "is-active", "--quiet", unit, allowed=(0, 1, 3, 4))
            if result.returncode == 0:
                violations.append(f"owner-still-active:{unit}")
    return violations


DROPIN_DIR = Path("/etc/systemd/system/surrealdb.service.d")
PROC_ROOT = Path("/proc")
SETTLE_MARGIN_SECONDS = 15

_TIMEOUT_FLAG = re.compile(r"^--(query|transaction)-timeout[= ]?(.+)?$")
_TIMEOUT_VALUE = re.compile(r"^([0-9]+)(s|m|h)?$")


def _parse_timeout_seconds(raw):
    match = _TIMEOUT_VALUE.match(raw.strip())
    if not match:
        return None
    value = int(match.group(1))
    unit = match.group(2) or "s"
    if unit == "m":
        value *= 60
    elif unit == "h":
        value *= 3600
    return value


def _read_proc_file(pid_dir, name):
    try:
        return (pid_dir / name).read_bytes()
    except OSError:
        return None


def find_db_processes(proc_root=PROC_ROOT):
    """扫描 procfs 找出运行中的 SurrealDB server 进程（argv 含 start 令牌）。

    返回 [(pid, argv, environ_bytes)]。容器内进程在主机 procfs 同样可见，
    environ 即 docker 注入后的实际生效环境。"""
    found = []
    try:
        entries = list(proc_root.iterdir())
    except OSError:
        return found
    for entry in entries:
        if not entry.name.isdigit():
            continue
        if entry.name == str(os.getpid()):
            continue
        cmdline = _read_proc_file(entry, "cmdline")
        if not cmdline:
            continue
        argv = [part.decode(errors="replace") for part in cmdline.split(b"\0") if part]
        if len(argv) < 2 or "start" not in argv[1:]:
            continue
        if "surreal" not in Path(argv[0]).name:
            continue
        environ = _read_proc_file(entry, "environ") or b""
        found.append((int(entry.name), argv, environ))
    return found


def running_db_timeouts(proc_root=PROC_ROOT):
    """运行中 SurrealDB 进程实际生效的 query/transaction 超时（秒）。

    磁盘 drop-in 文本只是一面之词：可能只写在注释里、被 UnsetEnvironment
    清掉、或被命令行覆盖（dot 复核 #699 复现的误判）。真正约束在途写的是
    运行进程的生效配置——读 /proc/<pid>/environ 与 cmdline，命令行优先于
    环境变量。进程不存在、读不到、缺失、为 0（禁用）或多个进程配置不一致
    即抛错 fail-closed。"""
    procs = find_db_processes(proc_root)
    if not procs:
        raise RuntimeError(
            "找不到运行中的 SurrealDB server 进程——无法核验生效超时，fail-closed")
    results = []
    for pid, argv, environ in procs:
        env_text = environ.decode(errors="replace")
        timeouts = {}
        for line in env_text.split("\0"):
            for kind in ("QUERY", "TRANSACTION"):
                prefix = f"SURREAL_{kind}_TIMEOUT="
                if line.startswith(prefix):
                    parsed = _parse_timeout_seconds(line[len(prefix):])
                    if parsed is not None:
                        timeouts[kind] = parsed
        index = 0
        while index < len(argv):
            flag = _TIMEOUT_FLAG.match(argv[index])
            if flag:
                kind = flag.group(1).upper()
                if flag.group(2):
                    raw = flag.group(2)
                elif index + 1 < len(argv):
                    raw = argv[index + 1]
                else:
                    raw = ""
                parsed = _parse_timeout_seconds(raw)
                if parsed is not None:
                    timeouts[kind] = parsed  # 命令行优先于环境变量
            index += 1
        results.append((pid, timeouts))
    first = results[0][1]
    for pid, timeouts in results[1:]:
        if timeouts != first:
            raise RuntimeError(
                f"多个 SurrealDB server 进程且生效超时不一致（{results}）——fail-closed")
    missing = {"QUERY", "TRANSACTION"} - set(first)
    if missing:
        raise RuntimeError(
            f"运行中 SurrealDB 进程（pid {results[0][0]}）未生效 {sorted(missing)} 超时"
            "——在途写无终结上界，拒绝在沉降窗口无依据的情况下备份")
    if 0 in first.values():
        raise RuntimeError("运行进程超时配置为 0（禁用）——在途写无终结上界，fail-closed")
    return first


DEFAULT_QUIESCE_ENDPOINT = "http://127.0.0.1:8000"
QUIESCE_HTTP_MARGIN = 15  # HTTP 客户端超时 = 屏障 TIMEOUT + 此余量（服务端计时才算数）


def read_db_credentials(path):
    """读 root 凭证 JSON（与异地备份同一格式 {"user","password"}）。"""
    try:
        values = json.loads(Path(path).read_text())
        user, password = values["user"], values["password"]
    except (OSError, ValueError, KeyError, TypeError) as error:
        raise RuntimeError(f"数据库凭证不可读（{path}）：{error}") from error
    if not isinstance(user, str) or not user or not isinstance(password, str) or not password:
        raise RuntimeError(f"数据库凭证缺失 user/password（{path}）")
    return user, password


def sql_statement(endpoint, auth, statement, timeout=30, ns=None, db=None):
    """对 loopback SurrealDB HTTP /sql 执行单条 root 级语句。

    响应是逐语句 [{result,status}]；任一语句非 OK 或 HTTP 层失败即
    RuntimeError——调用方据此 fail-closed，绝不把错误响应当成功。
    ns/db 给出时带 surreal-ns/surreal-db 头部（canary 写需要库上下文才能
    到达 commit 准入——无上下文的写在命名空间解析阶段就失败，永远
    测不到屏障）。"""
    token = base64.b64encode(":".join(auth).encode()).decode()
    headers = {"Authorization": "Basic " + token,
               "Accept": "application/json", "Content-Type": "text/plain"}
    if ns is not None:
        headers["surreal-ns"] = ns
    if db is not None:
        headers["surreal-db"] = db
    request = urllib.request.Request(endpoint.rstrip("/") + "/sql",
                                     data=statement.encode(), headers=headers)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            body = response.read()
    except urllib.error.HTTPError as error:
        detail = error.read()[:200]
        raise RuntimeError(f"SQL HTTP {error.code}: {detail!r}") from error
    except (urllib.error.URLError, OSError) as error:
        raise RuntimeError(f"SQL 连接失败（{endpoint}）：{error}") from error
    try:
        entries = json.loads(body)
    except ValueError as error:
        raise RuntimeError(f"SQL 响应非 JSON：{body[:200]!r}") from error
    if not isinstance(entries, list) or not entries:
        raise RuntimeError(f"SQL 响应为空或非数组：{body[:200]!r}")
    for entry in entries:
        if not isinstance(entry, dict) or entry.get("status") != "OK":
            raise RuntimeError(f"SQL 语句未成功：{json.dumps(entry)[:200]}")
    return entries[0].get("result")


def _duration(seconds):
    return f"{int(seconds + 0.5)}s"


def quiesce_writes(endpoint, auth, timeout_seconds, lease_seconds):
    """激活写静止屏障：拒新写 + 等在途写（含被放弃 COMMIT 追踪）归零后才返回。

    服务端屏障 TIMEOUT 到期未归零即 fail-closed（屏障保持激活、写仍被拒），
    因此 HTTP 客户端超时必须大于服务端 TIMEOUT——否则客户端先放弃会把
    「屏障仍在等」误读为失败。"""
    statement = (f"ALTER SYSTEM QUIESCE WRITES TIMEOUT {_duration(timeout_seconds)} "
                 f"LEASE {_duration(lease_seconds)};")
    token = sql_statement(endpoint, auth, statement,
                          timeout=timeout_seconds + QUIESCE_HTTP_MARGIN)
    # 屏障已激活时重发是幂等空操作并返回同一令牌（epoch）；每次激活的
    # epoch 单调不同，因此导出开始与结束各读一次且相等即证明同一屏障
    # 全程未断。非整数令牌意味着 fork 尚无此语义——fail-closed。
    if not isinstance(token, int) or isinstance(token, bool):
        raise RuntimeError(f"屏障激活未返回 epoch 令牌（fork 版本过旧？）：{token!r}")
    return token


def unquiesce_writes(endpoint, auth):
    """解除写静止屏障。幂等：屏障不存在/已解除/lease 已过期均为成功。"""
    return sql_statement(endpoint, auth, "ALTER SYSTEM UNQUIESCE;")


CANARY_NS = "sck_backup_canary"
CANARY_DB = "canary"


def ensure_canary_store(endpoint, auth):
    """在围栏预检阶段（屏障激活前）建立 canary 专用 ns/db 并写一行预热。

    必须是激活前：DEFINE 本身是目录写，屏障激活后会被拒。库体极小且
    常驻——每晚的 canary 行在解围栏后删除，ns/db 骨架保留无害。
    预热行的理由：数据库内首次写的 quota 引导路径不停留在 lease 内应答
    （fork 实证边缘）——canary 探测若恰好是该库史上首写，会挂起整个
    导出窗口而非快速被拒。预检时写一行（随后每晚的 DELETE 不清库骨架），
    首次探测起即为已开业库的写，享受快速拒绝语义。"""
    sql_statement(endpoint, auth, f"DEFINE NAMESPACE IF NOT EXISTS {CANARY_NS};")
    sql_statement(endpoint, auth, f"DEFINE DATABASE IF NOT EXISTS {CANARY_DB};",
                  ns=CANARY_NS)
    sql_statement(endpoint, auth, "UPSERT backup_canary:warmup SET n = 0;",
                  ns=CANARY_NS, db=CANARY_DB)


def probe_write(endpoint, auth):
    """屏障 canary：尝试一笔写，按命运分类。

    "refused"——被屏障拒绝（错误含 writes are quiesced）：屏障生效的实证，
    也是唯一算通过的结果；"landed"——写成功了：屏障已失效的铁证（租约
    到期或被解除）；"unknown"——传输层错误或非屏障错误，无法判定。
    编排在导出全程要求每次探测都是 refused：landed 证明屏障已失效，
    unknown 则不能证明同一屏障仍然有效——两者都使本次归档作废。

    canary 探测的是执行结果而不是自报状态——自报可能说谎，执行不能。
    写必须携带有效的 ns/db 上下文：无上下文的写在命名空间解析阶段
    就失败，永远到不了 commit 准入，测不到屏障（假绿）。"""
    try:
        sql_statement(endpoint, auth, "CREATE backup_canary:probe SET n = 1;",
                      ns=CANARY_NS, db=CANARY_DB)
    except RuntimeError as error:
        if "writes are quiesced" in str(error):
            return "refused"
        return "unknown"
    return "landed"


def _receipt_line(line):
    """备份进程 stdout 的一行若是完成回执（status ok 的 backup 模式、带
    64-hex sha256 与归档名）则返回解析后的 dict，否则 None。"""
    line = line.strip()
    if not line.startswith("{"):
        return None
    try:
        values = json.loads(line)
    except ValueError:
        return None
    if not isinstance(values, dict):
        return None
    if values.get("status") != "ok" or values.get("mode") != "backup":
        return None
    if not re.fullmatch(r"[a-f0-9]{64}", str(values.get("sha256") or "")):
        return None
    if not values.get("object"):
        return None
    return values


def validate_settle_config(settle_seconds, proc_root=PROC_ROOT):
    """沉降配置的运行时校验：运行进程实际生效超时必须存在且 settle ≥ 超时+余量。
    读到的不符合预期就 fail-closed，绝不按名义值空等。"""
    if settle_seconds <= 0:
        return
    timeouts = running_db_timeouts(proc_root)
    ceiling = max(timeouts.values())
    required = ceiling + SETTLE_MARGIN_SECONDS
    if settle_seconds < required:
        raise RuntimeError(
            f"沉降窗口 {settle_seconds}s < 运行进程实际生效超时 {ceiling}s + 余量 "
            f"{SETTLE_MARGIN_SECONDS}s——在途写可能在导出开始后仍在提交，fail-closed")


def settle_inflight(settle_seconds, closed_at, proc_root=PROC_ROOT):
    """在途写沉降：从「最后一道写入口确认关闭」（closed_at）起等待 settle_seconds。"""
    if settle_seconds <= 0:
        return
    validate_settle_config(settle_seconds, proc_root)
    remaining = settle_seconds - (time.monotonic() - closed_at)
    if remaining > 0:
        time.sleep(remaining)


def _activate_quiesce(undo, quiesce, checkpoint):
    """连接清零后激活数据库写静止屏障（事件驱动，取代固定沉降窗口）。

    屏障激活后一切新写在 commit 被拒（含 hono loopback——数据库层屏障是
    唯一真理点），并等在途写（含被放弃 COMMIT 的 30s 追踪）归零才返回；
    返回成功即导出一致性前提成立。失败（含 fork 无此原语的语法错误）即
    抛出——fence 回滚、备份不执行。成功后立即登记 state（含凭证路径——
    不是凭证本身——供崩溃恢复后的 unfence 解除）；登记前崩溃由 lease
    自动过期兜底。"""
    auth = quiesce.get("auth") or read_db_credentials(quiesce["credentials"])
    token = quiesce_writes(quiesce["endpoint"], auth, quiesce["timeout"], quiesce["lease"])
    undo["quiesced"] = True
    undo["quiesce_endpoint"] = quiesce["endpoint"]
    undo["quiesce_credentials"] = str(quiesce["credentials"])
    undo["quiesce_token"] = token
    checkpoint()


def fence(state_dir, flag_file=None, settle_seconds=0, quiesce=None):
    """建立围栏。写前登记：每一步的恢复信息先落 state.json 再执行，
    任何时刻崩溃后 `unfence` 都能凭状态完整恢复。任何失败即内部 unfence 回滚。

    settle_seconds：连接清零后的在途写沉降窗口。连接清零 ≠ 服务端事务结束
    （客户端断开后在途写可能继续提交——生产实证边界）。计时从「最后一道
    写入口确认关闭」（连接排空校验通过时刻）起算——在那一刻全部写入路径
    都已关闭，任何在途写只能是在此之前开始的，其终结上界为主机超时；
    因此窗口必须 ≥ 实际生效超时 + 余量——生效值以运行进程的 environ/cmdline
    为准（磁盘文本只是一面之词），运行时核验，读不到或不符即 fail-closed。

    quiesce：dict(endpoint/credentials/timeout/lease) 时改用数据库写静止
    屏障（ALTER SYSTEM QUIESCE WRITES）——事件驱动等待真实归零，取代固定沉降
    窗口；tikv WRITE_COMMIT_BOUND(50s)+ABANDONED_COMMIT_SETTLE(30s) 已证伪
    固定窗口算术，屏障是唯一正确路径。"""
    if flag_file is None:
        flag_file = FLAG_FILE
    state = read_state(state_dir)
    if state.get("fenced") is True:
        # 状态文件只是一面之词：主机重启后 iptables 规则消失、caddy 被手工改动、
        # owner 服务被拉起等都会让「以为已围栏」变成假象。逐项复核，任一不符
        # 先 unfence 再重新建立；恢复失败 fail-closed，不在状态不明的机器上备份。
        violations = verify_fence_intact(state)
        if not violations:
            # 复用路径：围栏此刻完整在位，但无法证明它已持续多久——保守起见不
            # 豁免沉降，从复核通过这一刻起全程等待。沉降期间围栏可能被破坏
            #（owner 被拉起、发布 reload caddy 等），等待后必须复核——
            # 被破坏即 fail-closed；围栏非本次建立，不拆解。
            if quiesce is not None:
                auth = quiesce.get("auth") or read_db_credentials(quiesce["credentials"])
                state["quiesce_token"] = quiesce_writes(
                    quiesce["endpoint"], auth, quiesce["timeout"], quiesce["lease"])
            else:
                settle_inflight(settle_seconds, time.monotonic())
            violations = verify_fence_intact(state)
            if violations:
                raise RuntimeError(
                    f"沉降期间围栏被破坏（{violations}）——fail-closed 不备份")
            return state
        unfence(state_dir)
    # 残留恢复信息（上次 fence 中途崩溃且未手工 unfence）必须先恢复干净：
    # 直接继续会用新 undo 覆盖旧恢复信息，caddy 原字节等内容将永久丢失。
    # 恢复失败即 fail-closed——不在状态不明的机器上执行备份。
    if any((state.get("flag"), state.get("caddy"), state.get("firewall"), state.get("owners"),
            state.get("quiesced"))):
        unfence(state_dir)
    state_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    # 快速失败：沉降无法通过运行时校验（主机未配置超时/超时过大）时，
    # 不进入围栏——围栏本身有成本，配置错误的机器上不应扰动写入路径。
    # quiesce 模式：凭证不可读/数据库不可达同样快速失败在围栏建立之前。
    if quiesce is not None:
        auth = quiesce.get("auth") or read_db_credentials(quiesce["credentials"])
        sql_statement(quiesce["endpoint"], auth, "INFO FOR ROOT;")
        ensure_canary_store(quiesce["endpoint"], auth)
    else:
        validate_settle_config(settle_seconds)
    undo = {"flag": False, "caddy": False, "firewall": False, "owners": [],
            "flag_file": str(flag_file), "fenced": False}

    def checkpoint():
        write_state(state_dir, undo)

    try:
        # 1. hono SDK 写围栏最先激活（2 秒拾取窗口），留出拾取与在途写完成时间。
        undo["flag"] = True
        checkpoint()
        atomic_write(flag_file, f"backup-window {int(time.time())}\n".encode())
        os.chmod(flag_file, 0o600)
        time.sleep(3)

        # 2. caddy 配置替换 + validate + reload；caddy 进程本身不停。
        #    磁盘替换前先登记原字节备份路径：此后无论 validate/reload 成败，
        #    回滚都必须恢复原字节，不得把 503 配置留在磁盘上。
        #    连接快照必须在 reload 前取（见 snapshot_caddy_db_connections）——
        #    数据库端口从生效配置解析，直连与 import 两种形态都支持。
        original = CADDYFILE.read_bytes()
        db_port = db_upstream_port(original)
        desired = fenced_config(original)
        if desired != original:
            backup_copy = state_dir / "Caddyfile.before"
            atomic_write(backup_copy, original)
            undo["caddy"] = True
            undo["caddy_backup"] = str(backup_copy)
            checkpoint()
            atomic_write(CADDYFILE, desired)
            command(CADDY, "validate", "--adapter", "caddyfile",
                    "--config", str(CADDYFILE))
            snapshot = snapshot_caddy_db_connections(db_port)
            command(SYSTEMCTL, "reload", "caddy")
        else:
            snapshot = ()

        # 3. 公网直连 8000 DROP（含既有连接数据包）。
        undo["firewall"] = True
        checkpoint()
        firewall(True)

        # 4. 停止 owner 服务并逐个登记（登记先于停止，崩溃后可恢复）。
        for unit in owner_units():
            result = command(SYSTEMCTL, "is-active", "--quiet", unit, allowed=(0, 1, 3, 4))
            if result.returncode == 0:
                undo["owners"].append(unit)
                checkpoint()
                command(SYSTEMCTL, "stop", unit)

        # 5. 既有连接清空校验：不清空即围栏失败（fail-closed，不执行备份）。
        verify_connections(db_port, snapshot)
        closed_at = time.monotonic()  # 最后一道写入口确认关闭时刻

        # 6. 在途写终结：quiesce 模式激活数据库写静止屏障（事件驱动等待
        #    真实归零，屏障激活即拒一切新写 commit——含 hono loopback）；
        #    否则从写入口确认关闭起完整等待 settle_seconds 固定窗口。
        if quiesce is not None:
            _activate_quiesce(undo, quiesce, checkpoint)
        else:
            settle_inflight(settle_seconds, closed_at)

        # 7. 沉降后复核：等待期间围栏可能被破坏（owner 被拉起、发布 reload
        #    caddy、flag 被移除等），导出前必须确认围栏仍完整。
        violations = verify_fence_intact(undo)
        if violations:
            raise RuntimeError(
                f"沉降期间围栏被破坏（{violations}）——fail-closed 不备份")
    except Exception:
        try:
            unfence(state_dir)
        except Exception:
            pass  # 原异常优先；恢复失败已由状态文件兜底，可手工 unfence 重试
        raise
    undo["fenced"] = True
    checkpoint()
    return undo


def _unfence_applied(applied):
    """按状态逆序恢复。幂等：每步对「已恢复/未执行」均安全重复。
    任何一步失败保留状态（由调用方决定不写清除态），重复 unfence 可续作。"""
    errors = []
    # 写静止屏障最先解除：owner 启动与网络恢复后写路径必须真正可用。
    # 解除失败不阻断网络恢复——lease 自动过期是兜底，但错误必须上报
    #（unfence 非零退出驱动 OnFailure 告警）。
    if applied.get("quiesced"):
        try:
            auth = read_db_credentials(applied["quiesce_credentials"])
            unquiesce_writes(applied.get("quiesce_endpoint", DEFAULT_QUIESCE_ENDPOINT), auth)
        except (RuntimeError, KeyError) as error:
            errors.append(f"unquiesce: {error}")
    for unit in reversed(applied.get("owners", [])):
        try:
            command(SYSTEMCTL, "start", unit)
        except RuntimeError as error:
            errors.append(f"start {unit}: {error}")
    if applied.get("firewall"):
        try:
            firewall(False)
        except RuntimeError as error:
            errors.append(f"firewall: {error}")
    if applied.get("caddy"):
        try:
            backup_copy = Path(applied.get("caddy_backup", str(STATE_DIR / "Caddyfile.before")))
            if backup_copy.exists():
                atomic_write(CADDYFILE, backup_copy.read_bytes())
                command(CADDY, "validate", "--adapter", "caddyfile", "--config", str(CADDYFILE))
                command(SYSTEMCTL, "reload", "caddy")
        except (RuntimeError, OSError) as error:
            errors.append(f"caddy restore: {error}")
    if applied.get("flag"):
        try:
            Path(applied.get("flag_file", str(FLAG_FILE))).unlink(missing_ok=True)
        except OSError as error:
            errors.append(f"flag remove: {error}")
    if errors:
        raise RuntimeError("unfence incomplete: " + "; ".join(errors))


def unfence(state_dir):
    """解除围栏。幂等：无任何恢复信息为 no-op 成功；部分失败保留状态，
    重复调用续作剩余步骤，全部成功才写清除态。"""
    state = read_state(state_dir)
    if not any((state.get("flag"), state.get("caddy"), state.get("firewall"), state.get("owners"),
            state.get("quiesced"))):
        write_state(state_dir, {"fenced": False})
        return
    _unfence_applied(state)
    write_state(state_dir, {"fenced": False})


def _drain_backup_stdout(process, captured):
    """备份进程 stdout 的读者：逐行转发 stderr（journal 可见性不变），
    同时扫描完成回执行。线程函数，随进程退出而结束。"""
    for line in process.stdout:
        sys.stderr.write(line)
        sys.stderr.flush()
        values = _receipt_line(line)
        if values is not None:
            captured.append(values)


def _terminate_process_group(process, sig=signal.SIGTERM):
    """终止备份进程的整个进程组（Popen start_new_session 使其自成一组）。
    进程已退出时静默——竞态无害，效果由随后的 wait 确认。"""
    try:
        os.killpg(os.getpgid(process.pid), sig)
    except (ProcessLookupError, PermissionError):
        pass


def run(state_dir, notify, backup_command, settle_seconds=0, quiesce=None):
    """完整编排：flock → fence → 备份进程 → 看到导出完成标记即 unfence →
    等备份结束。输出计时 JSON 回执。

    成功条件是严格合取，缺任何一项都返回失败——退出码 0 本身不够：
    1. 备份进程退出码 0；
    2. 导出完成标记出现（标记缺失意味着「导出+一致性复核完成」无证据，
       备份进程即使体面退出也可能什么都没导出）；
    3. 备份 stdout 出现有效完成回执（status ok/mode backup/64-hex sha256/
       归档名——回执是归档内容与校验和的载体，缺失即归档不可信）；
    4. quiesce 模式下，导出全程（fence 到完成标记）canary 写每次探测都
       必须被屏障明确拒绝——一笔落地是屏障失效（租约到期/被解除）的铁证，
       而 unknown/超时等无法判定的结果同样不能证明同一屏障持续有效：
       两者都立即终止备份进程、本次归档作废、非零返回。
       canary 探测执行结果而非自报状态——自报可能说谎，执行不能。

    退出码：解围栏失败永远非零（备份成功也一样）——写围栏残留是必须告警的
    事故状态，OnFailure 链路的触发前提就是入口非零。"""
    state_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    receipt = {}
    backup_rc = 1
    unfenced = False
    barrier_lapsed = False
    probe_auth = None
    fenced_state = None
    if quiesce is not None:
        try:
            probe_auth = read_db_credentials(quiesce["credentials"])
        except RuntimeError as error:
            # 凭证是 canary 抽测与 epoch 核验的唯一前提：读不到则两者都无证据，
            # 而屏障验证缺席的归档一致性不成立——fail-closed，连围栏都不建立。
            # 单读共享：本读与 fence 内各读必须同一次（quiesce["auth"] 下传），
            # 否则「首读失败、fence 重读成功」会让验证在静默中整体跳过。
            receipt["credential_error"] = str(error)[:200]
            print(f"屏障凭证不可读（{error}）——验证能力缺失，fail-closed 不备份",
                  file=sys.stderr)
            print(json.dumps(receipt, sort_keys=True))
            return 2
        quiesce = {**quiesce, "auth": probe_auth}
    captured = []
    token_mismatch = False
    # 放行文件：归档发布（上传/回执）的父进程显式许可。无有效首尾令牌、
    # 核验失败或屏障失效时永不写入——子进程在放行缺席下超时退出，正式
    # 对象与成功回执都不存在。
    approval = Path(str(notify) + ".approved")
    approval.unlink(missing_ok=True)

    def write_approval():
        """核验通过后的放行：内容与本次屏障令牌绑定。必须在解围栏前写入——
        解围栏后写恢复，放行的证据语义不再成立。"""
        token = fenced_state.get("quiesce_token") if fenced_state else None
        atomic_write(approval, str(token or 0).encode() + bytes([10]))

    def refuse_approval(process):
        receipt["approval_refused"] = round(time.monotonic(), 2)
        print("屏障核验未通过——不放行，终止备份进程", file=sys.stderr)
        _terminate_process_group(process)

    def verify_token_continuity():
        """导出结束端的屏障 epoch 核验：重发激活语句（屏障仍激活时幂等返回同一
        令牌），与导出开始端（fence 激活时）捕获的令牌比对。相等即证明同一屏障
        从激活到导出结束全程未断；不等、读不到或语句失败都不能证明连续性——
        fail-closed，本次归档作废。抽测写入是辅助证据，令牌相等才是连续性判据。"""
        nonlocal token_mismatch
        if quiesce is None or probe_auth is None:
            return
        expected = fenced_state.get("quiesce_token")
        try:
            actual = quiesce_writes(quiesce["endpoint"], probe_auth,
                                    quiesce["timeout"], quiesce["lease"])
        except RuntimeError as error:
            token_mismatch = True
            receipt["token_verify_error"] = str(error)[:200]
            print(f"屏障 epoch 核验失败（{error}）——连续性未证实，归档作废", file=sys.stderr)
            return
        receipt["quiesce_token_end"] = actual
        if expected is None or actual != expected:
            token_mismatch = True
            print(f"屏障 epoch 不连续（开始 {expected} ≠ 结束 {actual}）——归档作废",
                  file=sys.stderr)

    with open(state_dir / "lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        try:
            fenced_state = fence(state_dir, settle_seconds=settle_seconds, quiesce=quiesce)
            receipt["fence_on"] = round(time.monotonic(), 2)
            notify.unlink(missing_ok=True)
            # start_new_session：备份命令通常是壳脚本，终止必须覆盖整个进程组——
            # 只杀直接子进程时，孙进程（如 sleep、导出器）被孤儿化并继承 stdout
            # 管道，回执读取线程会一直阻塞到孙进程自然结束，失效终止形同虚设。
            process = subprocess.Popen(backup_command, stdout=subprocess.PIPE, text=True,
                                       start_new_session=True)
            reader = threading.Thread(target=_drain_backup_stdout, args=(process, captured),
                                      daemon=True)
            reader.start()
            while process.poll() is None:
                if notify.exists() and not unfenced:
                    receipt["export_done"] = round(time.monotonic(), 2)
                    verify_token_continuity()
                    if quiesce is not None and (token_mismatch or barrier_lapsed):
                        refuse_approval(process)
                    else:
                        write_approval()
                        receipt["approved"] = round(time.monotonic(), 2)
                    try:
                        unfence(state_dir)
                    except Exception as error:  # noqa: BLE001 — 首次解围栏失败由 finally 重试
                        print(f"early unfence failed, will retry: {error}", file=sys.stderr)
                        receipt["early_unfence_error"] = str(error)[:200]
                    else:
                        unfenced = True
                        receipt["unfenced"] = round(time.monotonic(), 2)
                elif not unfenced and probe_auth is not None and not barrier_lapsed:
                    # 导出一致性窗口内（解围栏前）持续确认屏障仍然有效：
                    # 租约到期或被解除后写恢复，canary 落地即铁证——归档
                    # 作废的唯一正确响应是立即终止备份，不让不可信归档上传。
                    verdict = probe_write(quiesce["endpoint"], probe_auth)
                    # 严格语义：只有「明确被拒」才算屏障仍然有效。
                    # landed 是失效铁证；unknown 不能证明同一屏障持续
                    # 有效——两者都使归档作废：立即终止备份进程，不让
                    # 不可信归档上传。
                    if verdict != "refused":
                        barrier_lapsed = True
                        receipt["barrier_lapsed"] = round(time.monotonic(), 2)
                        receipt["barrier_lapse_verdict"] = verdict
                        print(f"屏障有效性未证实（canary 探测结果 {verdict}），"
                              "终止备份进程", file=sys.stderr)
                        _terminate_process_group(process)
                time.sleep(2)
            try:
                backup_rc = process.wait(timeout=30)
            except subprocess.TimeoutExpired:
                _terminate_process_group(process, sig=signal.SIGKILL)
                backup_rc = process.wait()
            reader.join(timeout=10)
            receipt["backup_done"] = round(time.monotonic(), 2)
            # 备份进程在两次轮询之间结束时，导出标记可能刚落盘：
            # 补记 export_done（下界近似），finally 仍会完成解围栏。
            if notify.exists() and "export_done" not in receipt:
                receipt["export_done"] = receipt["backup_done"]
                verify_token_continuity()
                if quiesce is not None and (token_mismatch or barrier_lapsed):
                    receipt.setdefault("approval_refused", round(time.monotonic(), 2))
                    print("屏障核验未通过——不放行（备份进程已结束）", file=sys.stderr)
                elif "approved" not in receipt:
                    write_approval()
                    receipt["approved"] = round(time.monotonic(), 2)
        finally:
            if not unfenced:
                try:
                    unfence(state_dir)
                except Exception as error:  # noqa: BLE001 — 必须可见且驱动非零退出
                    print(f"unfence failed: {error}", file=sys.stderr)
                    receipt["unfence_error"] = str(error)[:200]
                else:
                    unfenced = True
                    receipt.setdefault("unfenced", round(time.monotonic(), 2))
    # canary 只在失效时落地过行；解围栏后尽力清理（清理失败不影响结论，
    # 但记入回执——残留行本身无害，下一晚的同 ID 写是幂等覆盖）。
    if probe_auth is not None:
        try:
            sql_statement(quiesce["endpoint"], probe_auth, "DELETE backup_canary;",
                          ns=CANARY_NS, db=CANARY_DB)
        except RuntimeError as error:
            receipt["canary_cleanup_error"] = str(error)[:200]
    receipt["backup_rc"] = backup_rc
    receipt["unfence_ok"] = unfenced
    if quiesce is not None and fenced_state is not None:
        receipt["quiesce_token_start"] = fenced_state.get("quiesce_token")
    backup_receipt = captured[-1] if captured else None
    if backup_receipt is not None:
        receipt["archive_object"] = backup_receipt.get("object")
    problems = []
    if backup_rc == 0:
        if not notify.exists():
            problems.append("备份退出码为 0 但导出完成标记缺失")
        if backup_receipt is None:
            problems.append("备份退出码为 0 但完成回执缺失或无效")
    if barrier_lapsed:
        problems.append("导出窗口内屏障有效性未证实（canary 探测非拒绝）——归档作废")
    if token_mismatch:
        problems.append("屏障 epoch 在导出开始与结束之间不连续或未证实——归档作废")
    if problems:
        receipt["invalidated"] = problems
    # 放行文件一次性有效：归档发布窗口结束即清除，隔夜的陈旧放行
    # 不得被下一晚的子进程误消费（启动处的 unlink 是第二道防线）。
    approval.unlink(missing_ok=True)
    print(json.dumps(receipt, sort_keys=True))
    if problems:
        return 2
    if not unfenced:
        return backup_rc if backup_rc != 0 else 2
    return backup_rc


def main():
    # REMAINDER 与可选参数混排有 argparse 已知的贪婪问题，直接在 '--' 处手工切分。
    argv = sys.argv[1:]
    backup_command = []
    if "--" in argv:
        split = argv.index("--")
        backup_command = argv[split + 1:]
        argv = argv[:split]
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("fence", "unfence", "run"))
    parser.add_argument("--state-dir", type=Path, default=STATE_DIR)
    parser.add_argument("--notify", type=Path,
                        default=Path("/run/surreal-ck-backup-export-complete"))
    parser.add_argument("--settle-seconds", type=float, default=0,
                        help="在途写沉降窗口（秒）：必须 ≥ 主机 SurrealDB query/transaction-timeout + 余量；"
                             "0 禁用（仅 fence/unfence 验收场景）")
    parser.add_argument("--quiesce-credentials", type=Path,
                        help='root 凭证 JSON（{"user","password"}）。给出即启用数据库写静止屏障'
                             "（ALTER SYSTEM QUIESCE WRITES），取代固定沉降窗口；fork 无此原语时"
                             "围栏必然失败回滚——fail-closed")
    parser.add_argument("--quiesce-endpoint", default=DEFAULT_QUIESCE_ENDPOINT,
                        help="loopback SQL 端点（默认 %(default)s）")
    parser.add_argument("--quiesce-timeout", type=float, default=60,
                        help="屏障等待在途写归零的服务端超时（秒）；超时屏障保持激活、写仍被拒")
    parser.add_argument("--quiesce-lease", type=float, default=900,
                        help="屏障租约（秒）：到期自动解除，防编排器崩溃后永久拒写")
    args = parser.parse_args(argv)
    quiesce = None
    if args.quiesce_credentials is not None:
        quiesce = {"endpoint": args.quiesce_endpoint,
                   "credentials": args.quiesce_credentials,
                   "timeout": args.quiesce_timeout,
                   "lease": args.quiesce_lease}
    if args.mode == "fence":
        fence(args.state_dir, quiesce=quiesce)
        return 0
    if args.mode == "unfence":
        unfence(args.state_dir)
        return 0
    if not backup_command:
        sys.exit("run 需要 -- 之后的备份命令")
    return run(args.state_dir, args.notify, backup_command,
               settle_seconds=args.settle_seconds, quiesce=quiesce)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except RuntimeError as error:
        sys.exit(str(error))
    except (OSError, KeyError, ValueError, subprocess.SubprocessError):
        sys.exit("备份窗口编排失败；核查主机状态与配置")
