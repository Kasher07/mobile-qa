#!/usr/bin/env bash
set -uo pipefail
[[ "${FLOW:-}" =~ ^[A-Za-z0-9._-]+$ ]] || { echo "bad FLOW"; exit 1; }
PASS="${PASS:-light}"; [[ "$PASS" =~ ^(light|dark|widgets)$ ]] || { echo "bad PASS"; exit 1; }
OUT="$PWD/out/android-$PASS-$FLOW"; mkdir -p "$OUT"
APK=$(ls "$RUNNER_TEMP"/ready/*.apk | head -1)
[ -n "$APK" ] || { echo "no prepared APK"; exit 1; }
FILE="$RUNNER_TEMP/ready/.maestro/$FLOW.yaml"; [ "$PASS" = widgets ] || [ -f "$FILE" ] || { echo "no flow $FLOW"; exit 1; }
AAPT=$(ls -d "$ANDROID_HOME"/build-tools/*/ | sort -V | tail -1)aapt2
{ echo "apk_bytes=$(stat -c %s "$APK") (x86_64 only)"
  "$AAPT" dump permissions "$APK" | sed 's/^/manifest: /'
  unzip -l "$APK" | awk '/lib\/.*\.so$/ {print "so: " $4 " " $1}'
  "$AAPT" dump xmltree --file AndroidManifest.xml "$APK" | grep -E "allowBackup|fullBackupContent|dataExtractionRules" | sed 's/^ */manifest: /'
} > "$OUT/checks.txt"
adb install -r "$APK"
if [ "$PASS" = dark ]; then
  adb shell cmd uimode night yes
  adb shell settings put system font_scale 2.0
else
  adb shell cmd uimode night no
fi
# Launcher hangs can cover the app. A second UiAutomation client would compete with Maestro.
for pkg in com.android.launcher3 com.google.android.apps.nexuslauncher; do
  adb shell pm disable-user --user 0 "$pkg" > /dev/null 2>&1 && echo "launcher off: $pkg" >> "$OUT/checks.txt"
done
adb shell settings put global hide_error_dialogs 1 > /dev/null 2>&1 || true
# JUnit carries flow failures. Missing JUnit means the runner itself needs investigation.
verdict() { if [ -s "$OUT/junit.xml" ]; then [ "$1" = 0 ] || echo "flow failed: verdict in junit.xml"; exit 0; fi; exit "$1"; }
status=0
if [ "$PASS" = widgets ]; then
  OUT="$OUT" FLOWS="$RUNNER_TEMP/ready/.maestro" node runner/app-widgets.mjs android > "$OUT/maestro.log" 2>&1 || status=1
  grep -E "^\[widgets" "$OUT/maestro.log" | sed -E 's/ - .*//' || true
  adb logcat -d -t 2000 '*:E' | grep -iE "ReactNative|AndroidRuntime|FATAL|$APP_ID|widget" | tail -200 > "$OUT/logcat-errors.txt" || true
  verdict $status
fi
( cd "$OUT" && maestro test --format junit --output "$OUT/junit.xml" --test-output-dir "$OUT/maestro" "$FILE" ) > "$OUT/maestro.log" 2>&1 || status=1
grep -E "^\[(Passed|Failed)\]" "$OUT/maestro.log" | sed -E 's/ \(.*//' || true # details stay in the sealed artifact
adb logcat -d -t 2000 '*:E' | grep -iE "ReactNative|AndroidRuntime|FATAL|$APP_ID" | tail -200 > "$OUT/logcat-errors.txt" || true
verdict $status
