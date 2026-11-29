#!/bin/sh
set -eu

# This script is installed next to the trusted release binary in the archive.
cd -- "$(dirname -- "$0")"
binary=./SurrealCollaboration
if [ ! -f "$binary" ] || [ ! -x "$binary" ]; then
    echo '找不到可执行的 SurrealCollaboration，请重新解包。' >&2
    exit 1
fi
if ! command -v ldd >/dev/null 2>&1; then
    echo '找不到 ldd，请在 README.md 列出的 Linux 系统上运行预检。' >&2
    exit 1
fi

# glibc ldd may return zero even when a library or symbol cannot be resolved.
if ! deps=$(LC_ALL=C ldd -r "$binary" 2>&1) || [ -z "$deps" ] ||
    printf '%s\n' "$deps" | grep -Eq 'not found|undefined symbol'; then
    printf '吉吉的共享库预检失败。请核对系统和架构，并按 README.md 安装依赖。\n%s\n' "$deps" >&2
    exit 1
fi
echo '吉吉的共享库预检通过。'
