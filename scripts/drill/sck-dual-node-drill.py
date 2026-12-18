#!/usr/bin/env python3
"""双节点蓝绿重叠演练 harness：两个 surreal 节点共用同一个 TiKV。

用途：验证跨节点行为（v4 撤权重扫等）——单节点演练测不出来的形态。
全部进程只绑定 127.0.0.1，独立端口段，与生产零接触；状态目录默认
/tmp/sck-dual-drill，down 子命令负责清场。

子命令：
  up            起 PD + TiKV + 两个 surreal 节点（--bin-a/--bin-b 可分别指定版本）
  down          停全部进程
  status        进程与健康状态
  revoke-test   跨节点撤权测量：A 撤权用户，测 B 上该用户连接被关闭的延迟
  tikv-outage   杀掉 TiKV N 秒（默认 40）再恢复，测两节点恢复时间
  switch        重叠核对后停 A 切到 B（含 sole 翻转，有 catalog-mode 接口则走接口）

SOLE 语义对齐生产蓝绿（docs/runbooks/bg-switch.md）：重叠期两色都必须 false
（目录缓存跨事务复用会遮蔽另一节点的变更）；切完后接流色回 true。
"""

import argparse
import base64
import json
import os
from pathlib import Path
import shutil
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request

PORTS = {
    "pd_client": 29379, "pd_peer": 29380,
    "tikv": 29160, "tikv_status": 29180,
    "node_a": 29501, "node_b": 29502,
}
ROOT = ("root", "root")


def fail(stage, detail):
    raise RuntimeError(f"{stage}: {detail}")


# ---------- 最小 websocket 客户端（stdlib-only） ----------

def ws_connect(host, port, timeout=10):
    sock = socket.create_connection((host, port), timeout=timeout)
    key = base64.b64encode(os.urandom(16)).decode()
    handshake = (f"GET /rpc HTTP/1.1\r\nHost: {host}:{port}\r\nUpgrade: websocket\r\n"
                 "Connection: Upgrade\r\n"
                 f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n")
    sock.sendall(handshake.encode())
    response = b""
    while b"\r\n\r\n" not in response:
        chunk = sock.recv(4096)
        if not chunk:
            raise ConnectionError("handshake eof")
        response += chunk
    if b"101" not in response.split(b"\r\n")[0]:
        raise ConnectionError(f"handshake rejected: {response.splitlines()[0]!r}")
    return sock


def ws_encode_text(data):
    """客户端文本帧（必须掩码）。"""
    mask = os.urandom(4)
    header = bytearray([0x81])
    size = len(data)
    if size < 126:
        header.append(0x80 | size)
    elif size < 65536:
        header.append(0x80 | 126)
        header += struct.pack(">H", size)
    else:
        header.append(0x80 | 127)
        header += struct.pack(">Q", size)
    masked = bytes(b ^ mask[i % 4] for i, b in enumerate(data))
    return bytes(header) + mask + masked


def ws_read_exact(sock, size):
    data = b""
    while len(data) < size:
        chunk = sock.recv(size - len(data))
        if not chunk:
            raise ConnectionError("eof")
        data += chunk
    return data


def ws_recv_frame(sock):
    """返回 (opcode, payload)；连接被对端关闭时抛 ConnectionError。"""
    header = ws_read_exact(sock, 2)
    opcode = header[0] & 0x0F
    length = header[1] & 0x7F
    if length == 126:
        length = struct.unpack(">H", ws_read_exact(sock, 2))[0]
    elif length == 127:
        length = struct.unpack(">Q", ws_read_exact(sock, 8))[0]
    payload = ws_read_exact(sock, length) if length else b""
    if opcode == 0x8:
        raise ConnectionError(f"close frame: {payload[:100]!r}")
    return opcode, payload


def ws_send_json(sock, obj):
    sock.sendall(ws_encode_text(json.dumps(obj).encode()))


def ws_call(sock, call_id, method, params, deadline=15):
    """发一个 JSON-RPC 调用并等到同 id 的响应；跳过 ping/通知帧。"""
    ws_send_json(sock, {"id": call_id, "method": method, "params": params})
    end = time.monotonic() + deadline
    while time.monotonic() < end:
        opcode, payload = ws_recv_frame(sock)
        if opcode != 0x1 or not payload:
            continue  # ping/pong/二进制——surreal 会发 ping，跳过
        message = json.loads(payload)
        if message.get("id") != call_id:
            continue  # live 通知等
        if "error" in message:
            raise RuntimeError(f"rpc {method}: {str(message['error'])[:160]}")
        return message.get("result")
    raise TimeoutError(f"rpc {method} 超时")


# ---------- 进程编排 ----------

def state_dir(args):
    path = Path(args.state)
    path.mkdir(parents=True, exist_ok=True)
    return path


def pidfile(state, name):
    return state / f"{name}.pid"


def start_process(state, name, command, env_extra=None, logname=None):
    log = open(state / f"{logname or name}.log", "ab")
    env = dict(os.environ)
    if env_extra:
        env.update(env_extra)
    process = subprocess.Popen(command, stdout=log, stderr=subprocess.STDOUT,
                               env=env, start_new_session=True)
    pidfile(state, name).write_text(str(process.pid))
    return process


def read_pid(state, name):
    path = pidfile(state, name)
    if not path.exists():
        return None
    try:
        pid = int(path.read_text().strip())
        os.kill(pid, 0)
        return pid
    except (ValueError, ProcessLookupError, PermissionError):
        return None


def stop_process(state, name, grace=8):
    pid = read_pid(state, name)
    if pid is None:
        pidfile(state, name).unlink(missing_ok=True)
        return False
    try:
        os.killpg(pid, signal.SIGTERM)
    except ProcessLookupError:
        pass
    end = time.monotonic() + grace
    while time.monotonic() < end:
        try:
            os.kill(pid, 0)
            time.sleep(0.2)
        except ProcessLookupError:
            pidfile(state, name).unlink(missing_ok=True)
            return True
    try:
        os.killpg(pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    pidfile(state, name).unlink(missing_ok=True)
    return True


def port_free(port):
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
        return probe.connect_ex(("127.0.0.1", port)) != 0


def wait_health(port, timeout=30, expect=200):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=2) as resp:
                if resp.status == expect:
                    return round(30 - (end - time.monotonic()), 2)
        except Exception:
            pass
        time.sleep(0.3)
    fail("健康等待", f"127.0.0.1:{port} {timeout}s 未就绪")


def http_sql(port, statements, timeout=30):
    token = base64.b64encode(":".join(ROOT).encode()).decode()
    req = urllib.request.Request(
        f"http://127.0.0.1:{port}/sql", data=statements.encode(),
        headers={"Authorization": "Basic " + token, "Accept": "application/json"},
        method="POST")
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read())


def cmd_up(args):
    state = state_dir(args)
    for label, port in PORTS.items():
        if not port_free(port):
            fail("preflight", f"端口 {port}（{label}）已被占用——先 down 或换机")
    for binary, label in ((args.pd_bin, "pd"), (args.tikv_bin, "tikv"),
                          (args.bin_a, "节点A"), (args.bin_b, "节点B")):
        if not Path(binary).is_file():
            fail("preflight", f"{label} 二进制不存在：{binary}")
    shutil.rmtree(state / "pd-data", ignore_errors=True)
    shutil.rmtree(state / "tikv-data", ignore_errors=True)

    start_process(state, "pd", [
        args.pd_bin, "--name=drill-dual-pd", f"--data-dir={state}/pd-data",
        f"--client-urls=http://127.0.0.1:{PORTS['pd_client']}",
        f"--peer-urls=http://127.0.0.1:{PORTS['pd_peer']}",
        "--initial-cluster=drill-dual-pd=http://127.0.0.1:29380",
    ])
    end = time.monotonic() + 20
    while time.monotonic() < end:
        if port_free(PORTS["pd_client"]) is False:
            break
        time.sleep(0.2)
    start_process(state, "tikv", [
        args.tikv_bin,
        f"--addr=127.0.0.1:{PORTS['tikv']}", f"--advertise-addr=127.0.0.1:{PORTS['tikv']}",
        f"--status-addr=127.0.0.1:{PORTS['tikv_status']}",
        f"--pd-endpoints=http://127.0.0.1:{PORTS['pd_client']}",
        f"--data-dir={state}/tikv-data",
    ])
    end = time.monotonic() + 30
    while time.monotonic() < end:
        if not port_free(PORTS["tikv"]):
            break
        time.sleep(0.3)
    else:
        fail("tikv 启动", "30s 未监听——日志见 state 目录")

    for tag, binary, port, sole in (("node_a", args.bin_a, PORTS["node_a"], args.sole_a),
                                    ("node_b", args.bin_b, PORTS["node_b"], args.sole_b)):
        start_process(state, tag, [
            binary, "start", "--log", "warn",
            "--user", ROOT[0], "--pass", ROOT[1],
            "--bind", f"127.0.0.1:{port}",
            f"tikv://127.0.0.1:{PORTS['pd_client']}",
        ], env_extra={"SURREAL_TIKV_SOLE_CATALOG_WRITER": sole}, logname=tag)
    for tag, port in (("node_a", PORTS["node_a"]), ("node_b", PORTS["node_b"])):
        wait_health(port)
    # 命名空间/库一次建好（幂等）
    http_sql(PORTS["node_a"], "DEFINE NS IF NOT EXISTS drill; DEFINE DB IF NOT EXISTS drill.d;")
    http_sql(PORTS["node_a"], "USE NS drill; DEFINE DATABASE IF NOT EXISTS d;")
    print(json.dumps({"status": "up", "sole": {"a": args.sole_a, "b": args.sole_b},
                      "ports": PORTS}, ensure_ascii=False))


def cmd_down(args):
    state = state_dir(args)
    for name in ("node_a", "node_b", "tikv", "pd"):
        stop_process(state, name)
    print(json.dumps({"status": "down"}, ensure_ascii=False))


def cmd_status(args):
    state = state_dir(args)
    report = {}
    for name in ("pd", "tikv", "node_a", "node_b"):
        pid = read_pid(state, name)
        report[name] = {"pid": pid, "alive": pid is not None}
    for tag, port in (("node_a", PORTS["node_a"]), ("node_b", PORTS["node_b"])):
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=2) as resp:
                report[tag]["health"] = resp.status
        except Exception:
            report[tag]["health"] = None
    print(json.dumps(report, ensure_ascii=False))


def cmd_revoke_test(args):
    state = state_dir(args)
    victim = "drillvictim"
    password = "drillpw"
    # A 上幂等重建用户（先删后建，忽略删除不存在的报错）
    http_sql(PORTS["node_a"], f"USE NS drill DB d; REMOVE USER IF EXISTS `{victim}` ON DATABASE;")
    http_sql(PORTS["node_a"],
             f"USE NS drill DB d; DEFINE USER `{victim}` ON DATABASE PASSWORD '{password}' ROLES EDITOR;")
    # 给跨节点目录传播一个对齐窗口（overlap 形态下目录变更经 tikv 传播）
    time.sleep(2)

    outcome = {"closed_within_s": None, "elapsed_s": None, "errors": []}

    def probe_connection():
        """B 上以 victim 身份挂起连接，周期性 query，记录断开时刻。"""
        try:
            sock = ws_connect("127.0.0.1", PORTS["node_b"])
            ws_call(sock, 1, "signin", [{"user": victim, "pass": password, "NS": "drill", "DB": "d"}])
            outcome["signin_ok"] = True
            seq = 100
            while True:
                try:
                    ws_call(sock, seq, "query", ["RETURN 1;"], deadline=10)
                    seq += 1
                    time.sleep(0.5)
                except (ConnectionError, TimeoutError, OSError) as error:
                    outcome["closed_within_s"] = round(time.monotonic() - outcome["t0"], 3)
                    outcome["close_reason"] = str(error)[:120]
                    return
        except Exception as error:  # signin 失败也要记录——可能是传播未到位
            outcome["errors"].append(f"probe: {str(error)[:140]}")

    outcome["t0"] = time.monotonic() + 1.0  # 给线程 1 秒完成 signin 后再撤权
    thread = threading.Thread(target=probe_connection, daemon=True)
    thread.start()
    time.sleep(1.0)
    if not outcome.get("signin_ok"):
        # signin 还没完成——短等一次再判
        time.sleep(2)
    if not outcome.get("signin_ok"):
        fail("revoke-test", f"victim 在 B 上 signin 失败：{outcome['errors'] or '未完成'}"
             "——目录传播未到位或建用户失败")
    revoke_at = time.monotonic()
    outcome["t0"] = revoke_at
    http_sql(PORTS["node_a"], f"USE NS drill DB d; REMOVE USER `{victim}` ON DATABASE;")
    deadline = args.timeout
    while time.monotonic() - revoke_at < deadline:
        if outcome["closed_within_s"] is not None:
            break
        time.sleep(0.2)
    elapsed = outcome["closed_within_s"]
    # 传播验证：撤权后在 B 上重新 signin 必须失败——若成功说明撤权根本没传播到 B，
    # 此时 closed=false 不能解释为「不关连接」，测量无效。
    propagated = None
    try:
        sock = ws_connect("127.0.0.1", PORTS["node_b"])
        ws_call(sock, 1, "signin", [{"user": victim, "pass": password, "NS": "drill", "DB": "d"}])
        propagated = False  # 竟然还能登录——撤权未传播
        sock.close()
    except Exception:
        propagated = True
    report = {
        "action": "revoke-test",
        "closed": elapsed is not None,
        "close_delay_s": elapsed,
        "timeout_s": deadline,
        "revocation_propagated": propagated,
        "note": "closed=false 即基线形态：旧版跨节点撤权不关连接（v4 要修的就是这个）；"
                "revocation_propagated=false 时该结论无效（撤权根本没到 B）",
        "errors": outcome["errors"],
    }
    print(json.dumps(report, ensure_ascii=False))


def cmd_tikv_outage(args):
    state = state_dir(args)
    pid = read_pid(state, "tikv")
    if pid is None:
        fail("tikv-outage", "tikv 不在运行")
    tikv_cmd = None
    try:
        with open(f"/proc/{pid}/cmdline", "rb") as fh:
            tikv_cmd = fh.read().split(b"\0")[0].decode()
    except OSError:
        pass
    kill_at = time.monotonic()
    os.killpg(pid, signal.SIGKILL)
    time.sleep(args.seconds)
    # 恢复：用保存的命令行重启（flags 与 up 一致——data-dir 复用）
    start_process(state, "tikv", [
        tikv_cmd or args.tikv_bin,
        f"--addr=127.0.0.1:{PORTS['tikv']}", f"--advertise-addr=127.0.0.1:{PORTS['tikv']}",
        f"--status-addr=127.0.0.1:{PORTS['tikv_status']}",
        f"--pd-endpoints=http://127.0.0.1:{PORTS['pd_client']}",
        f"--data-dir={state}/tikv-data",
    ])
    restore_at = time.monotonic()
    report = {"action": "tikv-outage", "outage_s": args.seconds, "nodes": {}}
    for tag, port in (("node_a", PORTS["node_a"]), ("node_b", PORTS["node_b"])):
        recovered = None
        end = time.monotonic() + 120
        while time.monotonic() < end:
            try:
                result = http_sql(port, "USE NS drill DB d; CREATE drill_probe SET t = time::now();", timeout=5)
                if result and all(p.get("status") == "OK" for p in result):
                    recovered = round(time.monotonic() - restore_at, 2)
                    break
            except Exception:
                pass
            time.sleep(1)
        report["nodes"][tag] = {"write_recovered_after_restore_s": recovered}
    report["tikv_down_wall_s"] = round(restore_at - kill_at, 2)
    print(json.dumps(report, ensure_ascii=False))


def cmd_switch(args):
    # 重叠核对：双向写读互通
    http_sql(PORTS["node_a"], "USE NS drill DB d; CREATE drill_switch SET src = 'via-a';")
    rows = http_sql(PORTS["node_b"], "USE NS drill DB d; SELECT * FROM drill_switch;")
    overlap_ok = any(p.get("status") == "OK" and p.get("result") for p in rows)
    state = state_dir(args)
    stop_process(state, "node_a")
    sole_flip = "skipped"
    try:
        token = base64.b64encode(":".join(ROOT).encode()).decode()
        req = urllib.request.Request(
            f"http://127.0.0.1:{PORTS['node_b']}/_internal/catalog-mode",
            data=json.dumps({"sole": True}).encode(),
            headers={"Authorization": "Basic " + token, "Content-Type": "application/json"},
            method="POST")
        with urllib.request.urlopen(req, timeout=5) as resp:
            body = json.loads(resp.read())
        # 对齐 runbook 验收：HTTP 200 且快照 effective 与目标一致才算生效
        if body.get("effective") is True:
            sole_flip = "catalog-mode: sole=true 已生效"
        else:
            sole_flip = f"catalog-mode 200 但 effective={body.get('effective')}——未生效"
    except Exception as error:
        sole_flip = f"接口不可用（{str(error)[:80]}）——旧版需改 sole.env 重启对齐"
    write_ok = None
    try:
        result = http_sql(PORTS["node_b"], "USE NS drill DB d; CREATE drill_switch SET src = 'post-switch-b';")
        write_ok = all(p.get("status") == "OK" for p in result)
    except Exception:
        write_ok = False
    print(json.dumps({"action": "switch", "overlap_cross_read_ok": overlap_ok,
                      "node_a_stopped": True, "sole_flip_b": sole_flip,
                      "post_switch_write_ok": write_ok}, ensure_ascii=False))


def main():
    parser = argparse.ArgumentParser(description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--state", default="/tmp/sck-dual-drill")
    sub = parser.add_subparsers(dest="cmd", required=True)

    up = sub.add_parser("up")
    up.add_argument("--bin-a", required=True, help="节点 A surreal 二进制路径")
    up.add_argument("--bin-b", required=True, help="节点 B surreal 二进制路径")
    up.add_argument("--pd-bin", default="/tmp/tikv-bin/pd-server")
    up.add_argument("--tikv-bin", default="/tmp/tikv-bin/tikv-server")
    up.add_argument("--sole-a", default="false", choices=("true", "false"))
    up.add_argument("--sole-b", default="false", choices=("true", "false"))
    up.set_defaults(fn=cmd_up)

    down = sub.add_parser("down")
    down.set_defaults(fn=cmd_down)

    status = sub.add_parser("status")
    status.set_defaults(fn=cmd_status)

    revoke = sub.add_parser("revoke-test")
    revoke.add_argument("--timeout", type=float, default=90,
                        help="等连接关闭的最长秒数（基线预期超时=不关）")
    revoke.set_defaults(fn=cmd_revoke_test)

    outage = sub.add_parser("tikv-outage")
    outage.add_argument("--seconds", type=float, default=40)
    outage.add_argument("--tikv-bin", default="/tmp/tikv-bin/tikv-server")
    outage.set_defaults(fn=cmd_tikv_outage)

    switch = sub.add_parser("switch")
    switch.set_defaults(fn=cmd_switch)

    args = parser.parse_args()
    args.fn(args)


if __name__ == "__main__":
    try:
        main()
    except RuntimeError as error:
        sys.exit(str(error))
    except (OSError, KeyError, ValueError, subprocess.SubprocessError) as error:
        sys.exit(f"演练失败：{str(error)[:200]}")
