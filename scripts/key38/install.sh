set -euo pipefail
umask 077
test "$RUNNER_ENVIRONMENT" = github-hosted
mkdir -p evidence "$RUNNER_TEMP/mount" "$RUNNER_TEMP/qa-app"
app="$RUNNER_TEMP/qa-app/吉吉.app"
bin="$app/Contents/MacOS/surreal-collaboration"
mount="$RUNNER_TEMP/mount"
for i in old candidate; do
  if [[ "$i" = old ]];then
    url=https://github.com/MainListActivity/surreal_ck/releases/download/v0.1.5/Jiji-macos-universal.dmg
    curl -fsSL --retry 3 "$url" -o old.dmg
    file=old.dmg
    digest=034b8643c66bf4a0a44ba0c9d89bbec6761677743370b12eaa35c348ca114c0f
    expected=0.1.5/8
  else
    file=packages/Jiji-macos-universal.dmg
    digest=ac80a6cacc463c1f1469711a5da719e35b3001342317050f0da536e8237e70da
    expected=0.1.4/3
  fi
  echo "$digest  $file" | shasum -a 256 -c -
  hdiutil attach -readonly -nobrowse -mountpoint "$mount" "$file" >/dev/null
  ditto "$mount/吉吉.app" "$app"
  hdiutil detach "$mount" >/dev/null
  codesign --verify --deep --strict "$app"
  lipo "$bin" -verify_arch arm64 x86_64
  version=$(plutil -extract CFBundleShortVersionString raw "$app/Contents/Info.plist")
  build=$(plutil -extract CFBundleVersion raw "$app/Contents/Info.plist")
  echo "$i $version/$build $digest"
  test "$expected" = "$version/$build"
  codesign -dv --verbose=4 "$app" 2>&1 | grep -E '^(Identifier|CDHash|Signature|TeamIdentifier)='
  "$bin" >/dev/null 2>&1 &
  pid=$!
  sleep 10
  kill -0 "$pid"
  screencapture -x "evidence/$i.png"
  kill "$pid"
  wait "$pid" || true
done
