#!/usr/bin/env bash
# Keep Ubuntu's existing authenticated apt repositories and dependency resolution.
# Retrying only metadata/archive acquisition avoids repeating an interrupted dpkg install.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
retry="$here/retry-network-install.sh"
# Root-owned timeout also bounds the apt descendants, not just the sudo client.
apt_options=(-o Acquire::http::Timeout=12 -o Acquire::https::Timeout=12 -o Acquire::Retries=0)
"$retry" ffmpeg-index 2 85 -- sudo timeout --kill-after=5s 75s apt-get "${apt_options[@]}" -o APT::Update::Error-Mode=any update
"$retry" ffmpeg-download 2 55 -- sudo timeout --kill-after=5s 45s apt-get "${apt_options[@]}" --download-only install -y ffmpeg
# The network is no longer necessary for this step: signed metadata selected the
# packages and apt verifies the package hashes. A failed installation is not retried.
"$retry" ffmpeg-local-install 1 55 -- sudo timeout --kill-after=5s 45s apt-get --no-download install -y ffmpeg
ffmpeg -version | sed -n '1p'
