#!/usr/bin/env bash
# Extract only the verified production-equivalent Linux/amd64 fork.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
exec python3 -B "$here/production-fork.py" extract "$@"
