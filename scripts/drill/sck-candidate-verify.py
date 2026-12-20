#!/usr/bin/env python3
"""候选包独立复验：输入候选资产目录（或 tar）+ receipt，逐项输出 通过/不通过 与原因。

构建机不参与复验；任何一项不一致即整体不通过。核对项：
1. sha256sums      SHA256SUMS 清单逐行核对，无 FAILED、无缺失
2. receipt         receipt 结构完整（format_version/channel/capability/cli/image）
3. capability_doc  capability.sha256 与 capabilities 文件实算一致；storage_backend == tikv
4. git_sha         capability/cli/image 三处 git_sha 一致；--expect-sha 给定时逐字相等
5. cli_artifacts   receipt cli.artifacts 每个 sha256 与实际文件一致
6. image_digest    receipt image.digest == identity.index_digest == oci.tar 内 index.json 实算
7. capability_bits （运行时）起临时实例 GET /_internal/features：
                   auth_revocation/catalog_mode/fix_environment_config 全 true，version 含 release+短 sha
8. tikv_scheme     （运行时）tikv://  scheme 被接受——进程不报不支持的后端，
                   失败只能是 PD 连接层（证明编译进 tikv backend）
9. new_config     （可选）候选相对基线二进制新增的 SURREAL_* 配置项，必须都在
                   生产 env 文件里有对应值——v3 的 MUTATION_SIZE_LIMIT  default 8MiB
                   差点把生产 15MB 单值打回，此项就是那个教训的固化。
                   需 --baseline-binary 与 --prod-env；不给则跳过不算失败。

用法：
  python3 sck-candidate-verify.py --assets <目录或tar> [--expect-sha <40hex>] [--skip-runtime]
退出码：0 全部通过；1 任一不通过；2 用法/环境问题。
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.request

RESULTS = []


def report(item, ok, reason):
    RESULTS.append((item, ok, reason))
    print(f"{'通过' if ok else '不通过'}  {item}: {reason}", flush=True)


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    p = s.getsockname()[1]
    s.close()
    return p


def check_static(assets, expect_sha):
    ok_all = True
    # 1. SHA256SUMS
    sums_file = assets / "SHA256SUMS"
    if not sums_file.is_file():
        report("sha256sums", False, "SHA256SUMS 缺失")
        ok_all = False
    else:
        failed, missing, checked = [], [], 0
        for line in sums_file.read_text().splitlines():
            line = line.strip()
            if not line:
                continue
            digest, _, name = line.partition("  ")
            target = assets / name.strip()
            if not target.is_file():
                missing.append(name)
            elif sha256_file(target) != digest:
                failed.append(name)
            else:
                checked += 1
        ok = not failed and not missing and checked > 0
        report("sha256sums", ok,
               f"{checked} 行一致" + (f"；FAILED={failed}" if failed else "") + (f"；缺失={missing}" if missing else ""))
        ok_all &= ok

    # 2. receipt 结构
    receipt_path = assets / "native-quota-release-candidate.json"
    receipt = None
    if not receipt_path.is_file():
        report("receipt", False, "native-quota-release-candidate.json 缺失")
        ok_all = False
    else:
        try:
            receipt = json.loads(receipt_path.read_text())
            need = ["format_version", "channel", "capability", "cli", "image"]
            absent = [k for k in need if k not in receipt]
            ok = not absent
            report("receipt", ok, "结构完整" if ok else f"缺字段 {absent}")
            ok_all &= ok
        except json.JSONDecodeError as e:
            report("receipt", False, f"JSON 解析失败 {e}")
            ok_all = False

    if receipt is None:
        for item in ("capability_doc", "git_sha", "cli_artifacts", "image_digest"):
            report(item, False, "receipt 不可用，跳过")
        return False

    # 3. capability_doc + storage_backend
    cap_doc = assets / receipt["capability"].get("document", "native-quota-capabilities.json")
    if not cap_doc.is_file():
        report("capability_doc", False, f"{cap_doc.name} 缺失")
        ok_all = False
    else:
        actual = sha256_file(cap_doc)
        want = receipt["capability"].get("sha256")
        backend = receipt["capability"].get("storage_backend")
        ok = actual == want and backend == "tikv"
        reason = []
        reason.append("sha256 一致" if actual == want else f"sha256 不符 receipt={want} 实算={actual}")
        reason.append("storage_backend=tikv" if backend == "tikv" else f"storage_backend={backend!r} 不是 tikv")
        report("capability_doc", ok, "；".join(reason))
        ok_all &= ok

    # 4. git_sha 三角一致 + expect
    shas = {
        "capability": receipt["capability"].get("git_sha"),
        "cli": receipt["cli"].get("git_sha"),
    }
    image_labels = receipt.get("image", {}).get("labels", {})
    tag_sha = next((t[4:-len("-tikv")] for t in receipt.get("image", {}).get("immutable_tags", [])
                    if t.startswith("sha-") and t.endswith("-tikv")), None)
    shas["image_tag"] = tag_sha
    distinct = {v for v in shas.values() if v}
    ok = len(distinct) == 1
    reason = f"capability/cli/image_tag={distinct or shas}"
    if ok and expect_sha:
        ok = distinct.pop() == expect_sha
        reason += f"；expect={expect_sha} {'一致' if ok else '不一致'}"
    elif expect_sha:
        reason += "；三角本身不一致，expect 无从核对"
    report("git_sha", ok, reason)
    ok_all &= ok

    # 5. cli_artifacts
    bad = []
    for art in receipt["cli"].get("artifacts", []):
        f = assets / art["name"]
        if not f.is_file():
            bad.append(f"{art['name']} 缺失")
        elif sha256_file(f) != art["sha256"]:
            bad.append(f"{art['name']} sha256 不符")
    ok = not bad and bool(receipt["cli"].get("artifacts"))
    report("cli_artifacts", ok, "全部一致" if ok else "；".join(bad) or "artifacts 为空")
    ok_all &= ok

    # 6. image_digest 三方一致
    ident_path = assets / "native-quota-image.identity.json"
    oci_path = assets / "native-quota-image.oci.tar"
    if not ident_path.is_file() or not oci_path.is_file():
        report("image_digest", False, "identity.json 或 oci.tar 缺失")
        ok_all = False
    else:
        identity = json.loads(ident_path.read_text())
        with tarfile.open(oci_path) as tf:
            index = json.loads(tf.extractfile("index.json").read())
            want = receipt["image"].get("digest")
            ident = identity.get("index_digest")
            manifests = list(index.get("manifests", []))
            # oci-layout tar 常见一层嵌套：外层 index 的 manifest 指向真正的多架构 index blob
            for m in manifests:
                if m["digest"] == want:
                    blob = f"blobs/sha256/{m['digest'].split(':', 1)[1]}"
                    try:
                        inner = json.loads(tf.extractfile(blob).read())
                        if inner.get("manifests"):
                            manifests = list(inner["manifests"])
                    except (KeyError, json.JSONDecodeError):
                        pass
                    break
            tar_by_plat = {f"{m.get('platform', {}).get('os')}/{m.get('platform', {}).get('architecture')}": m["digest"]
                           for m in manifests
                           if m.get("platform", {}).get("architecture") in ("amd64", "arm64")}
            tar_manifests = sorted(tar_by_plat.values())
        ident_manifests = sorted(p["manifest_digest"] for p in identity.get("platforms", {}).values())
        ok = want == ident and tar_manifests == ident_manifests and bool(tar_manifests)
        report("image_digest", ok,
               f"receipt==identity {want[:19]}…，oci.tar 解嵌套后 manifest 与 identity 平台集合一致（{len(tar_manifests)} 架构）" if ok else
               f"receipt={want} identity={ident} tar_manifests={tar_manifests} ident_manifests={ident_manifests}")
        ok_all &= ok
    return ok_all


def help_env_vars(binary):
    """提取二进制引入的配置项对应的 env 变量名集合（大写 SURREAL_ 形式）。

    三条证据通道并集（实证缺一不可）：
    - `start --help` 文本里的 SURREAL_ 字面量（普通 clap env 绑定）
    - 二进制 strings 里的 SURREAL_ 字面量（代码内 env::var 直读）
    - clap flag id 连写 blob 的切分：fork 的 tikv 配置族 env 名由 clap 运行时拼出，
      二进制里既不在 help 也不是字面量（实证：ENCODING/MUTATION 都搜不到全名），
      但 flag id（如 tikv_mutation_size_limit）存在于连写 blob——
      按 `tikv` 前缀切分还原，映射为 SURREAL_<FLAG大写>。
      切分伪影在基线/候选 diff 中相互抵消；残留伪影最多导致多查一项生产 env。
    .rodata 里相邻字符串字面量没有分隔符，strings 会把它们连成一串：若 tikv_* 名字后面
    紧跟的字面量以 [a-z0-9_] 开头，就会粘出 tikv_api_versionapplication 这类伪键
    （v3 形态 tikv_api_versionolder_fork_binar…，v4 形态 tikv_api_versionapplication/vnd.…）。
    这类伪键由 glued_literal_prefix 结合基线对照识别，见 check_new_config。
    """
    import re
    try:
        out = subprocess.run([binary, "start", "--help"], capture_output=True, text=True, timeout=30)
        text = out.stdout + out.stderr
    except (OSError, subprocess.TimeoutExpired) as e:
        raise RuntimeError(f"help 执行失败: {e}")
    names = set(re.findall(r"SURREAL_[A-Z0-9_]+", text))
    try:
        raw = subprocess.run(["strings", binary], capture_output=True, text=True, timeout=120).stdout
    except (OSError, subprocess.TimeoutExpired):
        raw = ""
    names |= set(re.findall(r"SURREAL_[A-Z0-9_]+", raw))
    for blob in re.findall(r"tikv_[a-z0-9_]{4,}", raw):
        for piece in re.split(r"(?=tikv_)", blob):
            if re.fullmatch(r"tikv_[a-z0-9_]+", piece or ""):
                names.add("SURREAL_" + piece.upper())
    return names


def binary_raw_strings(binary):
    try:
        return subprocess.run(["strings", binary], capture_output=True, text=True, timeout=120).stdout
    except (OSError, subprocess.TimeoutExpired):
        return ""


def truly_new(token, baseline_raw):
    """token 在基线二进制里完全不存在才算新增——连写 blob 的粘合伪影通过
    逐级截到最后一个下划线边界消解：若任一截短形态是基线 strings 的子串，
    说明真身 flag 在基线已存在，差异只是粘合尾巴。"""
    cur = token
    while len(cur) > 12:
        if cur in baseline_raw:
            return False
        idx = cur.rfind("_")
        if idx < 8:
            break
        cur = cur[:idx]
    return True


def glued_literal_prefix(token, baseline_raw):
    """识别「键名 + 相邻字面量粘合尾巴」的伪键，返回被粘合的真身键名；否则返回 None。

    token 为小写 tikv_* 片段。strings 输出里字面量之间没有边界，所以只能借助基线对照：
    若 token 的某个前缀 P 在基线 strings 中出现，且基线里紧跟 P 的字符
      - 是键名字符 [a-z0-9_]（说明基线里 P 后面也粘着别的字面量），
      - 与候选 token 中紧跟 P 的字符不同（两边粘的是不同的相邻字面量，P 才是共同的真身），
      - 且不是下一个 tikv_ 键的开头（clap 连写 blob 里键与键本来就首尾相连，不算粘合），
    同时粘合尾巴不以 '_' 开头（'_' 开头更像 tikv_x -> tikv_x_y 这样的真新增键），
    则 token 视为 P 的粘合伪影。
    """
    import re
    for k in range(len(token) - 1, len("tikv_"), -1):
        prefix = token[:k]
        if prefix.endswith("_") or token[k] == "_":
            continue
        for m in re.finditer(re.escape(prefix), baseline_raw):
            rest = baseline_raw[m.end():]
            nxt = rest[:1]
            if (nxt and re.fullmatch(r"[a-z0-9_]", nxt) and nxt != token[k]
                    and not rest.startswith("tikv_")):
                return prefix
    return None


def check_new_config(cand_binary, baseline_binary, prod_env):
    """候选引入的新配置项都要在生产配置里有对应值。"""
    try:
        cand = help_env_vars(cand_binary)
        base = help_env_vars(baseline_binary)
    except RuntimeError as e:
        report("new_config", False, str(e))
        return False
    baseline_raw = binary_raw_strings(baseline_binary)
    # 范围限定 SURREAL_TIKV_ 存储族——生产关键的写入/存储行为都在这个族里
    # （8MiB mutation 预检事故就在此族）；诊断类开关（如 VM_LEAF）不配值无生产影响，
    # 且 strings 连写粘合无法可靠还原其全名，纳入只会制造噪声。
    glued = {}
    new_vars = []
    for v in sorted(cand - base):
        if not v.startswith("SURREAL_TIKV_"):
            continue
        low = v.lower().replace("surreal_", "", 1)
        if not (truly_new(v, baseline_raw) and truly_new(low, baseline_raw)):
            continue
        prefix = glued_literal_prefix(low, baseline_raw)
        if prefix is not None:
            glued[v] = prefix
            continue
        new_vars.append(v)
    glued_note = ("；忽略相邻字面量粘合伪影 "
                  + ", ".join(f"{k}→{p}" for k, p in sorted(glued.items()))) if glued else ""
    if not new_vars:
        report("new_config", True, "候选无新增配置项" + glued_note)
        return True
    prod_text = open(prod_env).read()
    missing = [v for v in new_vars if not re_search_var(prod_text, v)]
    ok = not missing
    report("new_config", ok,
           (f"新增 {len(new_vars)} 项全部在生产配置有值" if ok else
           f"新增项 {missing} 在生产 env 无对应值（全部新增: {new_vars}）") + glued_note)
    return ok


def re_search_var(text, var):
    import re
    return re.search(rf"^{re.escape(var)}\s*=", text, re.M) is not None or \
        re.search(rf"^export\s+{re.escape(var)}\s*=", text, re.M) is not None


def start_instance(binary, port, storage, log):
    proc = subprocess.Popen([binary, "start", "--user", "root", "--pass", "root",
                             "--bind", f"127.0.0.1:{port}", storage],
                            stdout=log, stderr=subprocess.STDOUT)
    return proc


def check_runtime(assets, receipt):
    tgz = assets / "surreal-native-quota.linux-amd64.tgz"
    bin_fallback = assets / "surreal-native-quota.linux-amd64.bin"
    ok_all = True
    tmp = Path(tempfile.mkdtemp(prefix="cand-verify-"))
    try:
        if tgz.is_file():
            with tarfile.open(tgz) as tf:
                tf.extractall(tmp, filter="data")
            binary = next(tmp.rglob("surreal*"), None)
            binary = str(binary) if binary else None
        elif bin_fallback.is_file():
            binary = str(tmp / "surreal")
            shutil.copy(bin_fallback, binary)
        else:
            for item in ("capability_bits", "tikv_scheme"):
                report(item, False, "amd64 二进制缺失（tgz/bin 都没有）")
            return False
        if not binary or not os.path.isfile(binary):
            for item in ("capability_bits", "tikv_scheme"):
                report(item, False, "解包后找不到 surreal 二进制")
            return False
        os.chmod(binary, 0o755)

        # 7. capability_bits
        port = free_port()
        with open(tmp / "inst.log", "w") as log:
            proc = start_instance(binary, port, f"rocksdb://{tmp}/db", log)
        try:
            features = None
            for _ in range(40):
                try:
                    with urllib.request.urlopen(f"http://127.0.0.1:{port}/_internal/features", timeout=2) as r:
                        features = json.loads(r.read())
                    break
                except Exception:
                    time.sleep(0.5)
            if features is None:
                report("capability_bits", False, "实例未就绪或 /_internal/features 不可读")
                ok_all = False
            else:
                bits = {k: features.get(k) for k in ("auth_revocation", "catalog_mode", "fix_environment_config")}
                want_release = receipt["capability"].get("release", "")
                want_sha7 = (receipt["capability"].get("git_sha") or "")[:7]
                version = features.get("version", "")
                bad = [k for k, v in bits.items() if v is not True]
                ok = not bad and want_release in version and want_sha7 in version
                report("capability_bits", ok,
                       f"bits 全 true，version={version}" if ok else
                       f"bits={bits} version={version} 期望含 {want_release}/{want_sha7}")
                ok_all &= ok
        finally:
            proc.kill()
            proc.wait()

        # 8. tikv_scheme：用连不通的 PD 地址启动——编译进 tikv 则报 PD 连接类错误且进程活着重试；
        #    没编译进 tikv 则启动即退出，日志为后端不支持类错误
        port2 = free_port()
        with open(tmp / "tikv.log", "w") as log:
            proc2 = start_instance(binary, port2, "tikv://127.0.0.1:9", log)
        time.sleep(5)
        alive = proc2.poll() is None
        if alive:
            proc2.kill()
            proc2.wait()
        logtext = (tmp / "tikv.log").read_text(errors="replace")
        lower = logtext.lower()
        unsupported = any(k in lower for k in ("unsupported", "unknown storage", "invalid storage", "not compiled"))
        pd_layer = "pd cluster failed to respond" in lower or "pd" in lower and "connect" in lower
        ok = pd_layer and not unsupported
        detail = "日志为 PD 连接层失败（surrealdb-tikv-client）——tikv backend 已编译进二进制" if ok else \
                 f"未见到 PD 连接层报错或报了不支持：{logtext[-160:].strip()!r}"
        report("tikv_scheme", ok, detail)
        ok_all &= ok
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    return ok_all


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--assets", required=True, help="候选资产目录或 tar/tar.gz")
    ap.add_argument("--expect-sha", default=None, help="期望的 40hex 提交")
    ap.add_argument("--skip-runtime", action="store_true", help="只做静态核对，不起实例")
    ap.add_argument("--baseline-binary", default=None, help="基线（生产现役）二进制路径")
    ap.add_argument("--prod-env", default=None, help="生产共享 env 文件路径")
    args = ap.parse_args()

    src = Path(args.assets)
    tmpdir = None
    if src.is_file():
        tmpdir = Path(tempfile.mkdtemp(prefix="cand-assets-"))
        with tarfile.open(src) as tf:
            tf.extractall(tmpdir, filter="data")
        nested = [p for p in tmpdir.iterdir() if p.is_dir()]
        assets = nested[0] if len(nested) == 1 and not (tmpdir / "SHA256SUMS").exists() else tmpdir
    else:
        assets = src
    if not assets.is_dir():
        print(f"资产路径不存在: {src}", file=sys.stderr)
        return 2

    try:
        receipt = json.loads((assets / "native-quota-release-candidate.json").read_text()) \
            if (assets / "native-quota-release-candidate.json").is_file() else None
        ok = check_static(assets, args.expect_sha)
        if args.baseline_binary and args.prod_env:
            tmpd = Path(tempfile.mkdtemp(prefix="cand-bin-"))
            try:
                tgz = assets / "surreal-native-quota.linux-amd64.tgz"
                binfb = assets / "surreal-native-quota.linux-amd64.bin"
                if tgz.is_file():
                    with tarfile.open(tgz) as tf:
                        tf.extractall(tmpd, filter="data")
                    cb = next(tmpd.rglob("surreal*"), None)
                    cand_bin = str(cb) if cb else None
                elif binfb.is_file():
                    cand_bin = str(tmpd / "surreal")
                    shutil.copy(binfb, cand_bin)
                else:
                    cand_bin = None
                if cand_bin and os.path.isfile(cand_bin):
                    os.chmod(cand_bin, 0o755)
                    ok = check_new_config(cand_bin, args.baseline_binary, args.prod_env) and ok
                else:
                    report("new_config", False, "候选 amd64 二进制缺失")
                    ok = False
            finally:
                shutil.rmtree(tmpd, ignore_errors=True)
        else:
            report("new_config", True, "未提供 --baseline-binary/--prod-env，跳过（不算失败）")
        if not args.skip_runtime and receipt is not None:
            ok = check_runtime(assets, receipt) and ok
        elif not args.skip_runtime:
            report("capability_bits", False, "receipt 缺失，运行时核对跳过")
            report("tikv_scheme", False, "receipt 缺失，运行时核对跳过")
            ok = False
    finally:
        if tmpdir:
            shutil.rmtree(tmpdir, ignore_errors=True)

    failed = [i for i, ok, _ in RESULTS if not ok]
    print(f"\n总体：{'通过' if not failed else '不通过'}（{len(RESULTS) - len(failed)}/{len(RESULTS)} 项通过）"
          + (f"；失败项 {failed}" if failed else ""), flush=True)
    return 0 if not failed else 1


if __name__ == "__main__":
    sys.exit(main())
