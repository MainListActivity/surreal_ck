#!/usr/bin/env bash
set -euo pipefail
umask 077
export PATH="$RUNNER_TEMP/qa/bin:$PATH"
export DIGEST=cec417097413bdcc1fd15cbbecd07cc37bfc50b060cb893f77863224207e695e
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
    kill -0 "$peer" || exit 1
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
Exec=/usr/bin/google-chrome --user-data-dir=$JIJI_TEST_PROFILE %u
MimeType=x-scheme-handler/https;
END
printf '[Default Applications]\nx-scheme-handler/https=qa.desktop\n' > "$XDG_CONFIG_HOME/mimeapps.list"
export BROWSER="/usr/bin/google-chrome --user-data-dir=$JIJI_TEST_PROFILE %s"
openbox >/dev/null 2>&1 &
google-chrome --no-first-run --no-default-browser-check --disable-sync --disable-background-networking --user-data-dir="$JIJI_TEST_PROFILE" --remote-debugging-address=127.0.0.1 --remote-debugging-port=0 about:blank >/dev/null 2>&1 &
sleep 5
test -s "$JIJI_TEST_PROFILE/DevToolsActivePort"
python scripts/native-client/desktop-acceptance.py --source packages --role "$1" --nonce "$ROUND" --sha256 "$DIGEST" --evidence "evidence/$1"
