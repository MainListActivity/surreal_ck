#!/usr/bin/env bash
set -euo pipefail
umask 077
export PATH="$RUNNER_TEMP/qa/bin:$PATH"
export DIGEST=$(sha256sum packages/Jiji-linux-x64.tar.gz|cut -d' ' -f1)
export HOME="$RUNNER_TEMP/home-$1"
export JIJI_TEST_PROFILE="$HOME/test-chrome" JIJI_ISOLATED_RUNNER=1
# Process-local device timezone for the dedicated Linux QA client; never change host clock.
export TZ=America/Phoenix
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
# Use the profile from the real login of this phase. The actual URL arrives
# from the installed application's OS browser-open request, not a test goto.
if [[ "$1" == https://o.maplayer.top/t/ck/logout || "$1" == https://l.maplayer.top/w/*/meeting ]]; then
  profile=$(cat "$HOME/current-browser-profile")
  [[ "$profile" =~ ^(new|restart|old|old_restart|reboot|group|seed|direct|switch)$ ]] || exit 1
  exec google-chrome --user-data-dir="$JIJI_TEST_PROFILE-$profile" --no-first-run --remote-debugging-port=0 "$1" >/dev/null 2>&1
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
openssl rand -hex 32 | tr -d '\n' | gnome-keyring-daemon --unlock --components=secrets >/dev/null
python scripts/candidate38/upgrade.py "$1"
