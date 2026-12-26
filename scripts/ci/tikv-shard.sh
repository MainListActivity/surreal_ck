#!/usr/bin/env bash
# 在没有预装 PD/TiKV 的单测分片里准备二进制，再用 tikv-drain-fixture.sh 执行给定命令。
# 版本与 sha256 必须和 quality-gate.yml 的「TiKV+drain」步骤一致。
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
bin="$(mktemp -d)"
trap 'rm -rf "$bin"' EXIT

fetch() { # <名称> <压缩包 sha256> <二进制 sha256>
  curl -sfL --retry 3 -o "$bin/$1.tgz" "https://tiup-mirrors.pingcap.com/$1-v8.5.0-linux-amd64.tar.gz"
  echo "$2  $bin/$1.tgz" | sha256sum -c -
  tar -xzf "$bin/$1.tgz" -C "$bin" "$1-server"
  echo "$3  $bin/$1-server" | sha256sum -c -
}
fetch pd 40069970172f0aa14e655a2d5af09aae79c0688fedc47abdae84d7fd9ec34903 6cfbad02195273ff9953c170c2a476e49cde958f37712a6c38b012d9749a9aac
fetch tikv bc1266b5a5a82dea39c75f93f84b2d5118b73ad5a82a3f43a370e9f4264257eb 8db87da89a54baf8034e7dbbaca6dc0fca9ed1f2a3041e03eaabff402bebd38b

export PD_BINARY="$bin/pd-server" TIKV_BINARY="$bin/tikv-server" FORK_BINARY="$bin/surreal"
"$here/extract-production-fork.sh" "$FORK_BINARY"
"$here/tikv-drain-fixture.sh" -- "$@"
