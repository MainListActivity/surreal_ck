#!/usr/bin/env python3 -I
"""计算 origin server 运行时产物内容指纹。

用法：origin-runtime-fingerprint.py --archive <release.tar.gz> [--env-additions <path>]

指纹范围（宁多勿少：集合内任何字节变化都必须重启 hono 才生效或影响激活结果）：
  - server/ 全部（含迁移执行器、schema 漂移检查器；不含 server/runtime-release.json——
    它随每次发布必然变化，且只影响运营侧元信息，不影响运行时行为）
  - shared/ 全部（共享类型与全部迁移 SQL；迁移在 hono 启动时执行，SQL 变则必须重启）
  - deployer/ 全部（交付服务从激活的 release 运行；v1 不单独优化 deployer-only 发布）
  - patches/（pnpm patched 依赖，若存在）
  - 精确文件：package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json
    skills-lock.json bunfig.toml .npmrc
    scripts/deploy/origin-pre-start.sh（激活期执行的主机钩子）
    scripts/deploy/origin-runtime-fingerprint.py（本工具自身：语义变化必须使旧指纹失效）
  - env 增改文件内容（合成条目 <env-additions>）：env 变化必须重启才生效

集合外（web/ marketing/ ops/ docs/ .scratch/ .github/ native-*/ cloudflare/ 等）
不构成 hono 运行时产物：web 端 runtime-version.json 由 Cloudflare Pages 构建期
emit，与 origin 激活无关。

输出：单行十六进制指纹（manifest 的 sha256；manifest 为按路径排序的
"<sha256>  <relpath>" 行加上合成条目）。任何计算错误都以非零退出码失败，
调用方必须回退到完整激活（宁可多重启，不可错跳过）。
"""

import argparse
import hashlib
import sys
import tarfile

FORMAT_VERSION = "v1"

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
ENV_ENTRY = "<env-additions>"


def included(name: str) -> bool:
    name = name.lstrip("./")
    if name in EXCLUDED_FILES:
        return False
    if name in EXACT_FILES:
        return True
    if "node_modules/" in name:
        return False
    return any(name.startswith(prefix) for prefix in PREFIXES)


def fingerprint_archive(archive_path: str, env_additions: str | None) -> str:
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
    manifest += f"format  {FORMAT_VERSION}\n"
    return hashlib.sha256(manifest.encode()).hexdigest()


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--archive", required=True)
    parser.add_argument("--env-additions", default=None)
    args = parser.parse_args()
    print(fingerprint_archive(args.archive, args.env_additions))
    return 0


if __name__ == "__main__":
    sys.exit(main())
