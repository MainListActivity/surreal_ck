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
