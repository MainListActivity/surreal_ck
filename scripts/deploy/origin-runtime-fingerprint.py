#!/usr/bin/python3 -I
"""计算 origin server 运行时产物内容指纹。

用法：origin-runtime-fingerprint.py --archive <release.tar.gz> --bun-version <x.y.z> [--env-additions <path>]

指纹范围（宁多勿少：集合内任何字节变化都必须重启 hono 才生效或影响激活结果）：
  - server/（含迁移执行器、schema 漂移检查器；不含已知纯测试及 server/runtime-release.json——
    它随每次发布必然变化，且只影响运营侧元信息，不影响运行时行为）
  - shared/（共享类型与全部迁移 SQL；迁移在 hono 启动时执行，SQL 变则必须重启）
  - deployer/（交付服务从激活的 release 运行；不单独优化 deployer-only 发布）
  - patches/（pnpm patched 依赖，若存在）
  - 精确文件：package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json
    skills-lock.json bunfig.toml .npmrc
    scripts/deploy/origin-pre-start.sh（激活期执行的主机钩子）
    scripts/deploy/origin-runtime-fingerprint.py（本工具自身：语义变化必须使旧指纹失效）
  - 主服务 Bun 版本（来自发布脚本选定的可执行文件）
  - env 增改文件内容（合成条目 <env-additions>）：env 变化必须重启才生效

排除 server/shared/deployer 中以 .test.ts 结尾的测试文件，以及下列明确的 server/test/ 夹具。
其它夹具、未知文件、配置、迁移、依赖仍纳入。

集合外（web/ marketing/ ops/ docs/ .scratch/ .github/ native-*/ cloudflare/ 等）
不构成 hono 运行时产物：web 端 runtime-version.json 由 Cloudflare Pages 构建期
emit，与 origin 激活无关。

输出：单行十六进制指纹（manifest 的 sha256；manifest 为按路径排序的
"<sha256>  <relpath>" 行加上合成条目）。任何计算错误都以非零退出码失败，
调用方必须回退到完整激活（宁可多重启，不可错跳过）。
"""

import argparse
import hashlib
import re
import sys
import tarfile

FORMAT_VERSION = "v3"

PREFIXES = ("server/", "shared/", "deployer/", "patches/")
EXACT_FILES = {
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "tsconfig.json",
    "skills-lock.json",
    "bunfig.toml",
    ".npmrc",
    "scripts/deploy/origin-pre-start.sh",
    "scripts/deploy/origin-runtime-fingerprint.py",
}
# 发布元信息：随每次发布必然不同（sha/deploymentId），不反映运行时产物差异。
EXCLUDED_FILES = {"server/runtime-release.json"}
TEST_SOURCE_PREFIXES = ("server/", "shared/", "deployer/")
# Verified test-only entries. Keep new or uncertain non-test-named files in the input.
TEST_FIXTURES = {
    "server/test/astra1-daily-media-browser.ts",
    "server/test/claims-intent-memory.ts",
    "server/test/claims-portal-browser-fixture.ts",
    "server/test/d50-backup-restore-acceptance.py",
    "server/test/d50-vault-fixture.ts",
    "server/test/define-reader-fixture.ts",
    "server/test/delivery-crash-worker.ts",
    "server/test/entitlement-recovery-store.ts",
    "server/test/fake-temporary-grant-store.ts",
    "server/test/fixtures/claims-attachment-crash-worker.ts",
    "server/test/fixtures/root-query-child.ts",
    "server/test/memory-surreal-fork.ts",
    "server/test/paddle-checkout-102-matrix.ts",
    "server/test/paddle-event-queue-fixture.ts",
    "server/test/setup-env.ts",
    "server/test/websocket-probe.ts",
}
ENV_ENTRY = "<env-additions>"


def included(name: str) -> bool:
    name = name.lstrip("./")
    if name in EXCLUDED_FILES:
        return False
    if name in EXACT_FILES:
        return True
    if "node_modules/" in name:
        return False
    if name in TEST_FIXTURES or (name.startswith(TEST_SOURCE_PREFIXES) and name.endswith(".test.ts")):
        return False
    return any(name.startswith(prefix) for prefix in PREFIXES)


def fingerprint_archive(archive_path: str, env_additions: str | None, bun_version: str) -> str:
    if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", bun_version):
        raise SystemExit("invalid Bun version")
    entries: dict[str, str] = {}
    with tarfile.open(archive_path, "r:gz") as tar:
        for member in tar:
            name = member.name.lstrip("./")
            if not included(name):
                continue
            if member.isfile():
                extracted = tar.extractfile(member)
                if extracted is None:
                    raise SystemExit(f"cannot extract member {name}")
                digest = hashlib.sha256()
                while True:
                    chunk = extracted.read(1 << 20)
                    if not chunk:
                        break
                    digest.update(chunk)
                entries[name] = digest.hexdigest()
            elif member.issym() or member.islnk():
                entries[name] = hashlib.sha256(
                    ("link:" + member.linkname).encode()
                ).hexdigest()
    if "server/src" not in " ".join(entries.keys()) and not any(
        key.startswith("server/") for key in entries
    ):
        raise SystemExit("archive contains no server/ runtime files; refusing to fingerprint")
    env_digest = hashlib.sha256()
    if env_additions:
        with open(env_additions, "rb") as handle:
            env_digest.update(handle.read())
    entries[ENV_ENTRY] = env_digest.hexdigest()
    manifest = "".join(
        f"{entries[name]}  {name}\n" for name in sorted(entries)
    )
    manifest += f"bun  {bun_version}\n"
    manifest += f"format  {FORMAT_VERSION}\n"
    return hashlib.sha256(manifest.encode()).hexdigest()


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--archive", required=True)
    parser.add_argument("--env-additions", default=None)
    parser.add_argument("--bun-version", required=True)
    args = parser.parse_args()
    print(fingerprint_archive(args.archive, args.env_additions, args.bun_version))
    return 0


if __name__ == "__main__":
    sys.exit(main())
