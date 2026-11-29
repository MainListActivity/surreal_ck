#!/usr/bin/env python3
"""Linux runtime dependency manifest, preflight and clean-container acceptance.

The Linux installer is not a static bundle: it needs GTK4-era system libraries.
This script keeps one manifest (`linux-runtime-deps.json`) as the single source
of truth for the supported distributions, the APT runtime packages and the
soname-to-package mapping. It never changes the packaging or signing flow: it
only reads the built ELF files, renders the shipped documentation and reports
missing runtime libraries.
"""
from __future__ import annotations

import argparse
import fnmatch
import json
import pathlib
import shutil
import struct
import subprocess
import sys
import tarfile
import tempfile

HERE = pathlib.Path(__file__).resolve().parent
MANIFEST_PATH = HERE / 'linux-runtime-deps.json'
APP_DIR_NAME = 'Surreal Collaboration'
EXECUTABLE_NAME = 'SurrealCollaboration'
DOC_NAME = 'DEPENDENCIES.md'
PREFLIGHT_NAME = 'check-deps.sh'
ELF_MAGIC = b'\x7fELF'


class CheckError(Exception):
    """A dependency declaration or package layout problem."""


def load_manifest(path: pathlib.Path | None = None) -> dict:
    """Read and validate the runtime dependency manifest."""
    path = path or MANIFEST_PATH
    try:
        manifest = json.loads(path.read_text(encoding='utf-8'))
    except (OSError, ValueError) as error:
        raise CheckError(f'Runtime dependency manifest is unreadable: {error}') from error
    if not isinstance(manifest, dict) or manifest.get('schema') != 1:
        raise CheckError('Runtime dependency manifest schema must be 1')
    if manifest.get('platform') != 'linux':
        raise CheckError('Runtime dependency manifest must describe the linux platform')
    distributions = manifest.get('supported_distributions')
    if not isinstance(distributions, list) or not distributions:
        raise CheckError('Runtime dependency manifest must list supported distributions')
    for entry in distributions:
        if not isinstance(entry, dict) or not entry.get('id') or not entry.get('label'):
            raise CheckError('Every supported distribution needs an id and a label')
    packages = manifest.get('apt_packages')
    if not isinstance(packages, list) or not packages:
        raise CheckError('Runtime dependency manifest must list APT packages')
    if any(not isinstance(name, str) or not name.strip() for name in packages):
        raise CheckError('APT package names must be non-empty strings')
    if len(set(packages)) != len(packages):
        raise CheckError('APT package list must not repeat a package')
    sonames = manifest.get('soname_packages')
    if not isinstance(sonames, dict) or not sonames:
        raise CheckError('Runtime dependency manifest must map sonames to packages')
    for pattern, package in sonames.items():
        if not isinstance(pattern, str) or not isinstance(package, str):
            raise CheckError('soname_packages entries must be strings')
        if package not in packages:
            raise CheckError(f'soname mapping points at an unlisted package: {package}')
    for pattern in manifest.get('base_sonames', []):
        if not isinstance(pattern, str):
            raise CheckError('base_sonames entries must be strings')
    for name in manifest.get('skip_directories', []):
        if not isinstance(name, str) or not name:
            raise CheckError('skip_directories entries must be non-empty strings')
    for pattern in manifest.get('required_sonames', []):
        if not isinstance(pattern, str):
            raise CheckError('required_sonames entries must be strings')
        if not any(fnmatch.fnmatchcase(pattern, known) for known in sonames):
            raise CheckError(f'required soname has no package mapping: {pattern}')
    return manifest


def _elf_sections(fh, header: bytes) -> list[tuple[int, int, int, int]]:
    """Section headers as (name offset, type, offset, size)."""
    endian = '<' if header[5] == 1 else '>'
    e_shoff = struct.unpack_from(endian + 'Q', header, 40)[0]
    e_shentsize, e_shnum = struct.unpack_from(endian + 'HH', header, 58)
    if not e_shoff or not e_shnum:
        return []
    fh.seek(e_shoff)
    table = fh.read(e_shentsize * e_shnum)
    sections = []
    for index in range(e_shnum):
        base = index * e_shentsize
        name, kind = struct.unpack_from(endian + 'II', table, base)
        offset, size = struct.unpack_from(endian + 'QQ', table, base + 24)
        sections.append((name, kind, offset, size))
    return sections


def _elf_segments(fh, header: bytes) -> list[tuple[int, int, int, int]]:
    """Program headers as (type, offset, vaddr, file size)."""
    endian = '<' if header[5] == 1 else '>'
    e_phoff = struct.unpack_from(endian + 'Q', header, 32)[0]
    e_phentsize, e_phnum = struct.unpack_from(endian + 'HH', header, 54)
    if not e_phoff or not e_phnum:
        return []
    fh.seek(e_phoff)
    table = fh.read(e_phentsize * e_phnum)
    segments = []
    for index in range(e_phnum):
        base = index * e_phentsize
        kind = struct.unpack_from(endian + 'I', table, base)[0]
        offset, vaddr = struct.unpack_from(endian + 'QQ', table, base + 8)
        size = struct.unpack_from(endian + 'Q', table, base + 32)[0]
        segments.append((kind, offset, vaddr, size))
    return segments


def _c_string(table: bytes, offset: int) -> str:
    end = table.find(b'\0', offset)
    if end < 0:
        end = len(table)
    return table[offset:end].decode('utf-8', 'replace')


def elf_needed(path: pathlib.Path) -> list[str]:
    """DT_NEEDED entries of a 64-bit little/big endian ELF file."""
    with path.open('rb') as fh:
        header = fh.read(64)
        if len(header) < 64 or not header.startswith(ELF_MAGIC):
            raise CheckError(f'Not an ELF file: {path}')
        if header[4] != 2:
            raise CheckError(f'Only 64-bit ELF files are supported: {path}')
        endian = '<' if header[5] == 1 else '>'
        needed: list[str] = []
        sections = _elf_sections(fh, header)
        dynamic = None
        dynstr = None
        if sections:
            e_shstrndx = struct.unpack_from(endian + 'H', header, 62)[0]
            if e_shstrndx < len(sections):
                _, _, shstr_off, shstr_size = sections[e_shstrndx]
                fh.seek(shstr_off)
                shstr = fh.read(shstr_size)
                for name_off, _, offset, size in sections:
                    name = _c_string(shstr, name_off)
                    if name == '.dynamic':
                        dynamic = (offset, size)
                    elif name == '.dynstr':
                        dynstr = (offset, size)
        if dynamic and dynstr:
            fh.seek(dynstr[0])
            strtab = fh.read(dynstr[1])
            fh.seek(dynamic[0])
            entries = fh.read(dynamic[1])
            for index in range(0, len(entries) - 15, 16):
                tag, value = struct.unpack_from(endian + 'QQ', entries, index)
                if tag == 0:
                    break
                if tag == 1:
                    needed.append(_c_string(strtab, value))
            return needed
        # Section headers may be stripped: fall back to PT_DYNAMIC.
        segments = _elf_segments(fh, header)
        dynamic_segment = next((s for s in segments if s[0] == 2), None)
        if not dynamic_segment:
            return []
        _, dyn_offset, _, dyn_size = dynamic_segment
        fh.seek(dyn_offset)
        entries = fh.read(dyn_size)
        strtab_address = None
        raw: list[int] = []
        for index in range(0, len(entries) - 15, 16):
            tag, value = struct.unpack_from(endian + 'QQ', entries, index)
            if tag == 0:
                break
            if tag == 1:
                raw.append(value)
            elif tag == 5:
                strtab_address = value
        if strtab_address is None:
            return []
        for kind, offset, vaddr, size in segments:
            if kind != 1 or not vaddr <= strtab_address < vaddr + size:
                continue
            fh.seek(offset + (strtab_address - vaddr))
            strtab = fh.read(size - (strtab_address - vaddr))
            needed.extend(_c_string(strtab, value) for value in raw)
            break
        return needed


def match_package(soname: str, manifest: dict) -> str | None:
    """APT package that provides a soname, if the manifest declares one."""
    for pattern, package in sorted(manifest['soname_packages'].items()):
        if fnmatch.fnmatchcase(soname, pattern):
            return package
    return None


def is_base_soname(soname: str, manifest: dict) -> bool:
    """Whether the base system provides the soname without an extra package."""
    return any(fnmatch.fnmatchcase(soname, pattern) for pattern in manifest.get('base_sonames', []))


def classify(needed: list[str], manifest: dict) -> tuple[dict[str, str], list[str], list[str]]:
    """Split needed sonames into (mapped to package, base system, undeclared)."""
    mapped: dict[str, str] = {}
    base: list[str] = []
    undeclared: list[str] = []
    for soname in sorted(set(needed)):
        package = match_package(soname, manifest)
        if package:
            mapped[soname] = package
        elif is_base_soname(soname, manifest):
            base.append(soname)
        else:
            undeclared.append(soname)
    return mapped, base, undeclared


def elf_files(directory: pathlib.Path, manifest: dict) -> list[pathlib.Path]:
    """ELF executables of the app itself (bundled third-party runtimes are skipped)."""
    skipped = set(manifest.get('skip_directories', []))
    found = []
    for path in sorted(directory.rglob('*')):
        if not path.is_file():
            continue
        relative = path.relative_to(directory)
        if skipped.intersection(relative.parts[:-1]):
            continue
        with path.open('rb') as fh:
            if fh.read(4) == ELF_MAGIC:
                found.append(path)
    return found


def required_packages(mapped: dict[str, str], manifest: dict) -> list[str]:
    """APT packages needed by the given sonames, in manifest order."""
    wanted = set(mapped.values())
    return [name for name in manifest['apt_packages'] if name in wanted]


def apt_command(packages: list[str]) -> str:
    return 'sudo apt-get install -y --no-install-recommends ' + ' '.join(packages)


def verify_app_dir(directory: pathlib.Path, manifest: dict) -> dict:
    """Check every packaged ELF file against the manifest."""
    binaries = elf_files(directory, manifest)
    if not binaries:
        raise CheckError(f'No ELF executable found in {directory}')
    mapped: dict[str, str] = {}
    undeclared: list[str] = []
    for binary in binaries:
        needed = elf_needed(binary)
        part_mapped, _, part_undeclared = classify(needed, manifest)
        mapped.update(part_mapped)
        undeclared.extend(part_undeclared)
    if undeclared:
        names = ', '.join(sorted(set(undeclared)))
        raise CheckError(
            'Runtime dependency manifest does not declare: ' + names
            + '. Extend linux-runtime-deps.json before publishing.'
        )
    return {
        'binaries': [str(path.relative_to(directory)) for path in binaries],
        'sonames': sorted(mapped),
        'packages': required_packages(mapped, manifest),
    }


def render_note(manifest: dict) -> str:
    """Chinese dependency note shipped inside the package."""
    distributions = '\n'.join(
        f"- {entry['label']}" + ('（已验收）' if entry.get('verified') else '（未验收）')
        for entry in manifest['supported_distributions']
    )
    packages = ' '.join(manifest['apt_packages'])
    return f"""# 吉吉 协作客户端 · Linux 运行依赖

本包**不是全静态包**。程序在启动前由动态链接器装载下列系统运行库；
缺少任何一个时，系统会直接结束进程（退出码 127），界面不会出现任何提示，
也不会进入协作空间。

## 支持的发行版

{distributions}

其他基于 Debian/Ubuntu 的发行版通常也能运行，但未做验收，不在此承诺。

## 运行依赖（APT）

```
sudo apt-get update
sudo apt-get install -y --no-install-recommends {packages}
```

## 运行前自检

解压后先执行：

```
./{PREFLIGHT_NAME}
```

自检会用 `ldd` 检查运行库是否齐全；缺少时它会打印缺少的库名和上面的安装命令，
并以非零状态退出。它不会启动应用，也不会下载任何东西。

## 运行

```
./{EXECUTABLE_NAME}
```

首次启动会先校验可信更新策略：校验通过前应用保持锁定，网络不通时界面会
提示「重新检查更新」，点击即可重新发起校验。签名校验始终启用。

本清单只覆盖客户端自身的可执行文件。包内 `media-runtime/` 下的第三方采集
程序（ffmpeg 等）随包分发，其运行依赖由上游镜像自行提供。
"""


def render_preflight(manifest: dict) -> str:
    """Shell preflight shipped inside the package (no Python needed)."""
    packages = ' '.join(manifest['apt_packages'])
    return f"""#!/bin/sh
# 运行前自检：检查系统运行库是否齐全。缺库时给出安装命令，不启动应用。
set -eu
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
binary="$here/{EXECUTABLE_NAME}"
if [ ! -x "$binary" ]; then
  echo "找不到可执行文件：$binary" >&2
  exit 1
fi
missing=$(ldd "$binary" 2>/dev/null | awk '/not found/ {{print $1}}' | sort -u || true)
if [ -n "$missing" ]; then
  echo "缺少以下系统运行库："
  echo "$missing" | sed 's/^/  - /'
  echo
  echo "安装命令（Debian/Ubuntu）："
  echo "  sudo apt-get update"
  echo "  sudo apt-get install -y --no-install-recommends {packages}"
  echo
  echo "装好后重新运行本脚本确认，再启动应用。"
  exit 1
fi
echo "运行依赖齐全。"
"""


def render_release_note(manifest: dict) -> str:
    """Short release-page note with the supported distributions and packages."""
    distributions = '；'.join(entry['label'] for entry in manifest['supported_distributions'])
    packages = ' '.join(manifest['apt_packages'])
    return f"""# Linux 运行依赖（吉吉 协作客户端）

本发行物不是全静态包，需要下列系统运行库；缺少时动态链接器会在界面出现前
直接结束进程（退出码 127）。包内的 `DEPENDENCIES.md` 与 `check-deps.sh`
给出同样的说明和运行前自检。

支持的发行版：{distributions}

安装命令：

```
sudo apt-get update
sudo apt-get install -y --no-install-recommends {packages}
```
"""


def write_package_docs(app_dir: pathlib.Path, dist_dir: pathlib.Path, manifest: dict) -> None:
    """Write the shipped documentation and the release sidecar."""
    (app_dir / DOC_NAME).write_text(render_note(manifest), encoding='utf-8')
    preflight = app_dir / PREFLIGHT_NAME
    preflight.write_text(render_preflight(manifest), encoding='utf-8')
    preflight.chmod(0o755)
    dist_dir.mkdir(parents=True, exist_ok=True)
    (dist_dir / 'linux-runtime-dependencies.md').write_text(render_release_note(manifest), encoding='utf-8')
    (dist_dir / 'linux-runtime-dependencies.json').write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + '\n', encoding='utf-8'
    )


def container_script(manifest: dict, archive_name: str) -> str:
    """The clean-container acceptance script (install, unpack, resolve, self-check)."""
    packages = ' '.join(manifest['apt_packages'])
    return f"""
set -eu
apt-get update
apt-get install -y --no-install-recommends {packages}
rm -rf /tmp/pkg
mkdir -p /tmp/pkg
tar -xzf /work/{archive_name} -C /tmp/pkg
binary="/tmp/pkg/{APP_DIR_NAME}/{EXECUTABLE_NAME}"
test -x "$binary"
missing=$(ldd "$binary" | awk '/not found/ {{print $1}}' | sort -u || true)
if [ -n "$missing" ]; then
  echo "missing runtime libraries:"
  echo "$missing"
  exit 1
fi
test -f "/tmp/pkg/{APP_DIR_NAME}/{DOC_NAME}"
test -x "/tmp/pkg/{APP_DIR_NAME}/{PREFLIGHT_NAME}"
"/tmp/pkg/{APP_DIR_NAME}/{PREFLIGHT_NAME}"
echo "clean container runtime dependency check passed"
"""


def container_check(archive: pathlib.Path, image: str, manifest: dict) -> None:
    """Unpack the package in a clean container and prove the runtime libraries resolve."""
    if not shutil.which('docker'):
        raise CheckError('docker is required for the clean container acceptance')
    script = container_script(manifest, archive.name)
    command = [
        'docker', 'run', '--rm', '-v', f'{archive.parent}:/work:ro', '-w', '/work', image,
        'bash', '-c', script,
    ]
    result = subprocess.run(command, check=False)
    if result.returncode != 0:
        raise CheckError(f'Clean container dependency check failed in {image}')


def verify_package(archive: pathlib.Path, manifest: dict, container: str | None) -> None:
    """Unpack the shipped archive and check its ELF files and documentation."""
    with tempfile.TemporaryDirectory() as temporary:
        root = pathlib.Path(temporary)
        with tarfile.open(archive, 'r:gz') as tar:
            for member in tar.getmembers():
                if member.name.startswith('/') or '..' in pathlib.PurePosixPath(member.name).parts:
                    raise CheckError(f'Unsafe path in package: {member.name}')
            tar.extractall(root)
        app_dir = root / APP_DIR_NAME
        if not app_dir.is_dir():
            raise CheckError(f'Package does not contain {APP_DIR_NAME}/')
        if not (app_dir / DOC_NAME).is_file():
            raise CheckError(f'Package does not ship {DOC_NAME}')
        if not (app_dir / PREFLIGHT_NAME).is_file():
            raise CheckError(f'Package does not ship {PREFLIGHT_NAME}')
        report = verify_app_dir(app_dir, manifest)
        print('Packaged ELF files: ' + ', '.join(report['binaries']))
        print('Declared runtime packages: ' + ' '.join(report['packages']))
    if container:
        container_check(archive, container, manifest)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest='command', required=True)
    verify = sub.add_parser('verify-app', help='check a packaged app tree against the manifest')
    verify.add_argument('app_dir', type=pathlib.Path)
    verify.add_argument('--manifest', type=pathlib.Path, default=MANIFEST_PATH)
    package = sub.add_parser('verify-package', help='check the shipped archive')
    package.add_argument('archive', type=pathlib.Path)
    package.add_argument('--manifest', type=pathlib.Path, default=MANIFEST_PATH)
    package.add_argument('--container', help='also run the acceptance inside this clean container image')
    render = sub.add_parser('render', help='write the shipped documentation and release sidecar')
    render.add_argument('app_dir', type=pathlib.Path)
    render.add_argument('--dist', type=pathlib.Path, required=True)
    render.add_argument('--manifest', type=pathlib.Path, default=MANIFEST_PATH)
    manifest_only = sub.add_parser('manifest', help='validate the manifest itself')
    manifest_only.add_argument('--manifest', type=pathlib.Path, default=MANIFEST_PATH)
    args = parser.parse_args(argv)
    try:
        manifest = load_manifest(args.manifest)
        if args.command == 'manifest':
            print(f"manifest ok: {len(manifest['apt_packages'])} APT packages, "
                  f"{len(manifest['supported_distributions'])} supported distributions")
        elif args.command == 'verify-app':
            report = verify_app_dir(args.app_dir, manifest)
            print('Checked: ' + ', '.join(report['binaries']))
            print('Required APT packages: ' + ' '.join(report['packages']))
        elif args.command == 'verify-package':
            verify_package(args.archive, manifest, args.container)
        elif args.command == 'render':
            write_package_docs(args.app_dir, args.dist, manifest)
            print(f'wrote {DOC_NAME}, {PREFLIGHT_NAME} and the release sidecar')
    except CheckError as error:
        raise SystemExit('Linux runtime dependency check FAILED: ' + str(error)) from error
    return 0


if __name__ == '__main__':
    sys.exit(main())
