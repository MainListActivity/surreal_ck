from pathlib import Path
p=Path('scripts/native-client/android-install-smoke.sh')
s=p.read_text()
anchor='bounded 300 "$adb" -s "$serial" install --no-streaming "$apk"'
assert s.count(anchor)==1
s=s.replace(anchor,'''bounded 300 "$adb" -s "$serial" install --no-streaming "$PWD/old.apk"
component=top.maplayer.collaboration/com.longbridge.nsh.AppActivity
bounded 120 "$adb" -s "$serial" shell am start -W -n "$component" | tee "$evidence/old-launch.txt"
grep -q 'Status: ok' "$evidence/old-launch.txt"
sleep 18
bounded 10 "$adb" -s "$serial" shell pidof top.maplayer.collaboration
bounded 30 "$adb" -s "$serial" shell dumpsys package top.maplayer.collaboration > "$evidence/old-meta"
grep -E 'versionName=|versionCode=|firstInstallTime=|userId=' "$evidence/old-meta"
grep -q 'versionName=0.1.4' "$evidence/old-meta"
bounded 15 "$adb" -s "$serial" exec-out screencap -p > "$evidence/old.png"
bounded 300 "$adb" -s "$serial" install -r --no-streaming "$apk"''')
anchor='capture package.txt 20 "$adb" -s "$serial" shell dumpsys package top.maplayer.collaboration'
s=s.replace(anchor,anchor+'''
grep -E 'versionName=|versionCode=|firstInstallTime=|userId=' "$evidence/package.txt"
grep -q 'versionName=0.1.5' "$evidence/package.txt"
grep -q 'firstInstallTime=' "$evidence/old-meta"
diff <(grep -E 'firstInstallTime=|userId=' "$evidence/old-meta") <(grep -E 'firstInstallTime=|userId=' "$evidence/package.txt")
echo "Preserved firstInstallTime"''')
p.write_text(s)

import os
if os.getenv("PHONE")=="true":
    marker='bounded 300 "$adb" -s "$serial" install -r'
    s=s.replace(marker, """export ANDROID_SERIAL=$serial PATH="$ANDROID_HOME/platform-tools:$PATH"
bash "$script_dir/verify-app-link.sh" > "$evidence/old-link"
old_ok=true
if [[ "$RECORDS" != true ]] && ! python scripts/candidate38/phone.py old; then
  old_ok=false
  echo "Old Android exchange incomplete"
  touch "$RUNNER_TEMP/failed-old"
fi
""" +marker)
    s+="""
bash "$script_dir/verify-app-link.sh" > "$evidence/new-link"
python scripts/candidate38/phone.py new
adb shell am force-stop top.maplayer.collaboration
if adb shell pidof top.maplayer.collaboration; then exit 1; fi
echo "Confirmed process stopped"
sleep 5
bash "$script_dir/verify-app-link.sh" > "$evidence/restart-link"
python scripts/candidate38/phone.py restart
before=$(adb shell cat /proc/sys/kernel/random/boot_id)
adb reboot
bounded 150 adb wait-for-device
for i in {1..120};do
  if [[ "$(adb shell getprop sys.boot_completed | tr -d '\r')" = 1 ]];then break;fi
  sleep 2
done
test "$before" != "$(adb shell cat /proc/sys/kernel/random/boot_id)"
echo "Confirmed emulator reboot"
adb shell wm dismiss-keyguard
sleep 10
bash "$script_dir/verify-app-link.sh" > "$evidence/reboot-link"
python scripts/candidate38/phone.py reboot
test "$old_ok" = true
"""
    p.write_text(s)
