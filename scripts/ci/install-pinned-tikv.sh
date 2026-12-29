#!/usr/bin/env bash
# The same fixed PD/TiKV pair is used by all quality-gate jobs, including side suites.
# A restored cache must pass both ELF digests, independently of its cache key.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
[[ $# == 2 && $2 =~ ^(true|false|verify)$ ]] || { echo 'usage: install-pinned-tikv.sh DIRECTORY true|false|verify' >&2; exit 2; }
bin=$1 mode=$2
mkdir -p "$bin"
verify() {
  printf '%s  %s\n' '6cfbad02195273ff9953c170c2a476e49cde958f37712a6c38b012d9749a9aac' "$1/pd-server" | sha256sum -c -
  printf '%s  %s\n' '8db87da89a54baf8034e7dbbaca6dc0fca9ed1f2a3041e03eaabff402bebd38b' "$1/tikv-server" | sha256sum -c -
}
if [[ $mode == false ]]; then
  stage="$(mktemp -d "$bin/.tikv-verified.XXXXXX")"
  trap 'rm -rf -- "$stage"' EXIT
  fetch() {
    "$here/retry-network-install.sh" "$1-download" 2 100 -- \
      curl -sfL --proto '=https' --proto-redir '=https' --connect-timeout 10 --max-time 95 \
      -o "$stage/$1.tgz" "https://tiup-mirrors.pingcap.com/$1-v8.5.0-linux-amd64.tar.gz"
    printf '%s  %s\n' "$2" "$stage/$1.tgz" | sha256sum -c -
    tar -xzf "$stage/$1.tgz" -C "$stage" "$1-server"
  }
  fetch pd 40069970172f0aa14e655a2d5af09aae79c0688fedc47abdae84d7fd9ec34903
  fetch tikv bc1266b5a5a82dea39c75f93f84b2d5118b73ad5a82a3f43a370e9f4264257eb
  verify "$stage"
  mv -f "$stage/pd-server" "$stage/tikv-server" "$bin/"
fi
# A missing/mismatched entry on a claimed hit fails, rather than trusting or
# silently replacing it. No executable is invoked before both digests pass.
verify "$bin"
