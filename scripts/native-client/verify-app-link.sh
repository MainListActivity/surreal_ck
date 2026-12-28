#!/usr/bin/env bash
# Run on an isolated API 31+ emulator with the exact, signed APK installed.
set -euo pipefail
: "${ANDROID_SERIAL:?Specify the test emulator}"
[[ $ANDROID_SERIAL == emulator-* ]] || exit 2
pkg=top.maplayer.collaboration
url=https://l.maplayer.top/native/android/callback
adb shell pm verify-app-links --re-verify "$pkg"
for attempt in {1..90}; do
  if adb shell pm get-app-links --user cur "$pkg" | grep -Eq '^[[:space:]]*l\.maplayer\.top: verified[[:space:]]*$'; then
    break
  fi
  sleep 2
done
adb shell pm get-app-links --user cur "$pkg" | grep -E '^[[:space:]]*l\.maplayer\.top: verified[[:space:]]*$'
# No component targeting or manual approval. An unsolicited callback cannot authenticate.
resolve() {
  adb shell cmd package resolve-activity --brief -a android.intent.action.VIEW -c android.intent.category.BROWSABLE -d "$1" | tr -d '\r'
}
component='^top\.maplayer\.collaboration/(top\.maplayer\.collaboration)?\.auth\.AuthCallbackActivity$'
adb shell pm get-app-links --user cur "$pkg"
adb shell cmd package query-activities --brief -a android.intent.action.VIEW -c android.intent.category.BROWSABLE -d "$url"
resolved=$(resolve "$url")
printf 'Default handler: %s\n' "$resolved"

for other in "$url/extra" "top.maplayer.collaboration:/auth/callback"; do
  resolved=$(resolve "$other")
  printf 'Negative control: %s\n' "$resolved"
  if grep -Eq "$component" <<< "$resolved"; then exit 1; fi
done
launch=$(adb shell am start -W -a android.intent.action.VIEW -c android.intent.category.BROWSABLE -d "$url?state=unmatched")
printf "%s\n" "$launch"
adb shell dumpsys activity activities | grep -F 'AuthCallbackActivity' || true
adb logcat -d -s ActivityTaskManager:I | grep -F 'AuthCallbackActivity' || true
grep -q '^Status: ok' <<< "$launch"
grep -Eq '^Activity: top\.maplayer\.collaboration/(top\.maplayer\.collaboration)?\.auth\.AuthCallbackActivity' <<< "$launch"
echo "Verified routing only. Real IdP login remains pending."
