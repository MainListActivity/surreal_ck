#!/usr/bin/env bash
# Default to the verified production fork. The legacy memory pin requires an explicit switch.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
exec python3 -B "$here/production-fork.py" extract "$@"
