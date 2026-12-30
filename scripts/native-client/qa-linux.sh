#!/usr/bin/env bash
set -euo pipefail
umask 077
export PATH="$RUNNER_TEMP/qa/bin:$PATH"
export DIGEST=$(sha256sum packages/Jiji-linux-x64.tar.gz|cut -d' ' -f1)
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
if [[ "${MEETING_PAIR:-}" == yes && "$1" == https://l.maplayer.top/w/jiji-real-1230s-a/meeting ]]; then
  printf '%s\n' "$1" > "$HOME/meeting-url"
  exit 0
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
if [[ "$1" == b && "${DIRECT_BROWSER:-}" == yes ]]; then
  exec python scripts/native-client/meeting_audio.py
fi
python scripts/native-client/desktop-acceptance.py --source packages --role "$1" --nonce "$ROUND" --sha256 "$DIGEST" --evidence "evidence/$1"
