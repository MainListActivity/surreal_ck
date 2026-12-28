#!/usr/bin/env bash
set -euo pipefail
umask 077
export PATH="$RUNNER_TEMP/qa/bin:$PATH"
export DIGEST=0ac3edee1ec3fb5e1ea2ea326c211386800cd4c0a54600d633566c32ce8f50e1
if [[ $# == 0 ]]; then
  private=$(mktemp -d)
  trap 'rm -rf "$private"' EXIT
  printf '%s' "$QA_A" > "$private/a"
  printf '%s' "$QA_B" > "$private/b"
  unset QA_A QA_B
  export ROUND=$(python -c 'import secrets; print("".join(secrets.choice("23456789") for _ in range(8)))')
  mkdir evidence
  run_side() {
    JIJI_FIXTURE_FILE="$private/$1" xvfb-run -n "$2" -s '-screen 0 1440x1000x24' dbus-run-session -- bash "$0" "$1"
  }
  run_side b 92 & peer=$!
  for i in {1..160}; do
    if [[ -f evidence/b/03-workspace.png ]]; then break; fi
    if ! kill -0 "$peer" 2>/dev/null; then wait "$peer"; exit 1; fi
    sleep 1
  done
  test -f evidence/b/03-workspace.png
  run_side a 91
  wait "$peer"
  python scripts/native-client/desktop-pair.py "$ROUND" evidence/a "$DIGEST" evidence/b "$DIGEST"
  exit
fi
export HOME="$RUNNER_TEMP/home-$1"
export JIJI_TEST_PROFILE="$HOME/test-chrome" JIJI_ISOLATED_RUNNER=1
export XDG_CONFIG_HOME="$HOME/.config" XDG_DATA_HOME="$HOME/.local/share" XDG_RUNTIME_DIR="$HOME/runtime"
mkdir -p "$XDG_DATA_HOME/applications" "$XDG_CONFIG_HOME" "$XDG_RUNTIME_DIR"
cat > "$XDG_DATA_HOME/applications/qa.desktop" <<END
[Desktop Entry]
Type=Application
Name=QA
Exec=$HOME/qa-browser %u
MimeType=x-scheme-handler/https;
END
printf '[Default Applications]\nx-scheme-handler/https=qa.desktop\n' > "$XDG_CONFIG_HOME/mimeapps.list"
cat > "$HOME/qa-browser" <<'END'
#!/bin/bash
set -eu
if [[ "$1" == https://o.maplayer.top/t/ck/logout ]]; then
  exec google-chrome --user-data-dir="$JIJI_TEST_PROFILE" --no-first-run --start-minimized "$1" >/dev/null 2>&1
fi
[[ "$1" == https://o.maplayer.top/* ]] || exit 1
printf '%s\n' "$1" > "$HOME/launch.fifo"
END
chmod 700 "$HOME/qa-browser"
mkfifo -m 600 "$HOME/launch.fifo"
mkdir -p "$HOME/bin"
ln -s "$HOME/qa-browser" "$HOME/bin/xdg-open"
export PATH="$HOME/bin:$PATH"
export BROWSER="$HOME/qa-browser"
openbox >/dev/null 2>&1 &
export XDG_SESSION_TYPE=x11
export XDG_CURRENT_DESKTOP=GNOME
export PLAYWRIGHT_BROWSERS_PATH="$RUNNER_TEMP/qa-browsers"
python scripts/native-client/desktop-acceptance.py --source packages --role "$1" --nonce "$ROUND" --sha256 "$DIGEST" --evidence "evidence/$1"
