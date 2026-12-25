#!/usr/bin/env python3
"""由 catalog.json 和 git 历史生成主机手装文件清单 manifest.json。

用法：generate.py          重新生成清单
      generate.py --check  CI 校验：清单过期、脚本漏登记或安装脚本的校验值过期时报错

历史只取主线上已有的版本，未合入的中间提交不会进入清单。
"""
import argparse
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
MANIFEST = HERE / "manifest.json"
INSTALLER = "scripts/deploy/backup-window/sck-backup-v4-install.sh"
INSTALLABLE = re.compile(r"\.(?:py|sh|service|timer|socket|sudoers|conf|conf\.in|yaml|env\.example)$|/[^/.]+$|/Caddyfile$")
TEST_FILE = re.compile(r"(?:^|/)(?:test_[^/]*|[^/]*(?:\.test\.|\.unit\.test\.|\.integration\.|_test\.)[^/]*)$|/(?:fixture|systemd-fixture)\.py$")
INSTALL_PATH = re.compile(r"/usr/local/sbin/([A-Za-z0-9_][A-Za-z0-9_.-]*[A-Za-z0-9])")


def git(*args):
    return subprocess.run(["git", "-C", str(ROOT), *args], check=True, capture_output=True).stdout


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def history(source, base, current, extra):
    """主线上出现过的其他版本，从新到旧；同一内容只记最近一次引入。"""
    versions, seen = [], {current}
    log = git("log", "--first-parent", "--diff-merges=first-parent", "--no-renames", "--raw", "--no-abbrev",
              "--format=commit %H %cs", base, "--", source).decode()
    commit = date = ""
    for line in log.splitlines():
        if line.startswith("commit "):
            _, commit, date = line.split()
        elif line.startswith(":"):
            blob = line.split()[3]
            if set(blob) == {"0"}:
                continue
            digest = sha256(git("cat-file", "blob", blob))
            if digest not in seen:
                seen.add(digest)
                versions.append({"sha256": digest, "commit": commit, "date": date})
    return versions + [item for item in extra if item["sha256"] not in seen]


def dependencies(content, own, paths):
    """文件内容（不含整行注释）引用的其他手装文件。"""
    if own.endswith(".txt"):
        return []
    text = "\n".join(line for line in content.decode().splitlines() if not line.lstrip().startswith("#"))
    text = text.replace("@%n.service", "@.service")
    if own.endswith(".timer"):
        text += "\n" + re.sub(r"\.timer$", ".service", Path(own).name)
    found = []
    for path in paths:
        name = Path(path).name
        pattern = re.escape(path) if "." not in name else rf"(?:{re.escape(path)}|(?<![\w/.-]){re.escape(name)}|/{re.escape(name)})"
        if path != own and re.search(pattern + r"(?![\w.-])", text):
            found.append(path)
    return found


def build(catalog):
    base = git("merge-base", "HEAD", "origin/main").decode().strip()
    targets = [path for group in catalog["groups"] for _, path, _ in group["files"]]
    files = []
    for group in catalog["groups"]:
        for source, path, mode in group["files"]:
            content = (ROOT / source).read_bytes()
            digest = sha256(content)
            files.append({
                "path": path, "mode": mode, "sha256": digest, "source": source, "group": group["name"],
                "depends": dependencies(content, path, targets),
                "previous": history(source, base, digest, catalog["previous_versions"].get(source, [])),
            })
    return {"version": 1, "optional": {g["name"]: g["optional"] for g in catalog["groups"] if "optional" in g}, "files": files}


def problems(catalog, manifest):
    errors = []
    sources = [f["source"] for f in manifest["files"]]
    paths = [f["path"] for f in manifest["files"]]
    for name, values in (("来源", sources), ("主机路径", paths)):
        errors += [f"{name}重复：{v}" for v in sorted({v for v in values if values.count(v) > 1})]
    registered = set(sources) | set(catalog["not_compared"])
    tracked = git("ls-files", "--cached", "--others", "--exclude-standard", "scripts/deploy", "scripts/ops").decode().splitlines()
    candidates = {f for f in tracked if INSTALLABLE.search(f) and not TEST_FILE.search(f)}
    errors += [f"没有登记，请写入 catalog.json 的 groups 或 not_compared：{f}" for f in sorted(candidates - registered)]
    errors += [f"登记的文件不存在：{f}" for f in sorted(registered) if not (ROOT / f).is_file()]
    for doc in git("ls-files", "docs/runbooks", "scripts/deploy", "scripts/ops").decode().splitlines():
        if not doc.endswith((".md", ".service")) or not (ROOT / doc).is_file():
            continue
        for name in INSTALL_PATH.findall((ROOT / doc).read_text(encoding="utf-8")):
            path = "/usr/local/sbin/" + name
            if path not in paths and path not in catalog["unregistered_paths"]:
                errors.append(f"{doc} 提到的主机文件没有登记：{path}")
    installer = (ROOT / INSTALLER).read_text(encoding="utf-8")
    by_name = {Path(f["source"]).name: f["sha256"] for f in manifest["files"]}
    pins = dict(re.findall(r'^WANT_SHA_(\w+)="([0-9a-f]{64})"', installer, re.M))
    for name, variable in re.findall(r'"([\w.-]+):\$WANT_SHA_(\w+)"', installer):
        if pins.get(variable) != by_name.get(name):
            errors.append(f"{INSTALLER} 内置的 {name} 校验值已过期，应为 {by_name.get(name)}")
    return sorted(set(errors))


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    catalog = json.loads((HERE / "catalog.json").read_text(encoding="utf-8"))
    missing = [s for g in catalog["groups"] for s, _, _ in g["files"] if not (ROOT / s).is_file()]
    if missing:
        raise SystemExit("登记的文件不存在：" + "、".join(missing))
    manifest = build(catalog)
    errors = problems(catalog, manifest)
    text = json.dumps(manifest, ensure_ascii=False, indent=1) + "\n"
    if args.check:
        if not MANIFEST.is_file() or MANIFEST.read_text(encoding="utf-8") != text:
            errors.append("manifest.json 与当前文件不一致，请运行 python3 scripts/deploy/host-files/generate.py 并提交结果")
    else:
        MANIFEST.write_text(text, encoding="utf-8")
    for error in errors:
        print(f"[host-files] {error}", file=sys.stderr)
    if not errors:
        print(f"[host-files] {len(manifest['files'])} 个手装文件已登记")
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main())
