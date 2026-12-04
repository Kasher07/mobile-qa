#!/usr/bin/env bash
# One shard, inside android-emulator-runner: installs the prepared release APK and runs one Maestro flow (FLOW) in
# light mode, or with PASS=dark in dark mode at font scale 2.0; records APK size, permissions and backup rules.
# PASS=widgets: the widget step instead of a flow (runner/app-widgets.mjs; the launchers stay off for it too).
# Results in out/android-<pass>-<flow>.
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
# The emulator's launcher (Pixel Launcher on google_apis, Quickstep on AOSP) froze while the app was being installed
# and raised "... isn't responding" over the app in 4 of 6 runs (2026-11-23). The flows never need a home screen:
# switch the launchers off (a dialog of a stopped app goes with it) and hide system error dialogs. No watcher runs
# during the flow: a second UiAutomation client would fight Maestro's.
for pkg in com.android.launcher3 com.google.android.apps.nexuslauncher; do
  adb shell pm disable-user --user 0 "$pkg" > /dev/null 2>&1 && echo "launcher off: $pkg" >> "$OUT/checks.txt"
done
adb shell settings put global hide_error_dialogs 1 > /dev/null 2>&1 || true
# The verdict travels in junit.xml, which bin/app-qa-lib.mjs summarize reads: a failed flow is a test result, not a broken
# run, so the step passes and GitHub sends no "workflow run failed" mail (about 50 such mails in November, 2026-11-27).
# No junit.xml means Maestro or the widget step itself broke: that stays a failed step.
verdict() { if [ -s "$OUT/junit.xml" ]; then [ "$1" = 0 ] || echo "flow failed: verdict in junit.xml"; exit 0; fi; exit "$1"; }
status=0
if [ "$PASS" = widgets ]; then
  OUT="$OUT" FLOWS="$RUNNER_TEMP/ready/.maestro" node runner/app-widgets.mjs android > "$OUT/maestro.log" 2>&1 || status=1
  grep -E "^\[widgets" "$OUT/maestro.log" | sed -E 's/ - .*//' || true
  adb logcat -d -t 2000 '*:E' | grep -iE "ReactNative|AndroidRuntime|FATAL|$APP_ID|widget" | tail -200 > "$OUT/logcat-errors.txt" || true
  verdict $status
fi
# PERF=1 (app-qa --perf): frame times from `dumpsys gfxinfo`. The emulator action sets the three animation scales to 0, which
# Reanimated reads as "reduce motion" (NativeProxy.getIsReducedMotion: transition scale 0): the app's own loops would not run at
# all. A real phone has 1.0, so the perf run sets 1.0 before the app starts. Flows ask for per-screen numbers over HTTP
# (runner/perf-gfx.mjs serve); the whole flow is captured too (label "flow").
if [ "${PERF:-}" = 1 ]; then
  PERF_DIR="$OUT/perf"; mkdir -p "$PERF_DIR"
  for sc in window_animation_scale transition_animation_scale animator_duration_scale; do adb shell settings put global "$sc" 1.0; done
  { echo "perf: gfxinfo capture on"; for sc in window_animation_scale transition_animation_scale animator_duration_scale; do echo "perf: $sc=$(adb shell settings get global $sc | tr -d '\r')"; done
    echo "perf: sdk=$(adb shell getprop ro.build.version.sdk | tr -d '\r') model=$(adb shell getprop ro.product.model | tr -d '\r')"; } >> "$OUT/checks.txt"
  export PERF_OUT="$PERF_DIR" PERF_PKG="$APP_ID"
  # Cold start (runner/perf-start.mjs): the first launch after install, then N cold starts (PERF_STARTS, default 5). Each ends with
  # am force-stop, and the flow launches the app itself (clearState), so nothing it needs is left over. Never fails the run.
  node runner/perf-start.mjs >> "$OUT/checks.txt" 2>&1 || echo "perf: cold start not measured" >> "$OUT/checks.txt"
  node runner/perf-gfx.mjs serve > "$PERF_DIR/server.log" 2>&1 &
  PERF_PID=$!
  node runner/perf-gfx.mjs reset > /dev/null 2>&1 || true
fi
( cd "$OUT" && maestro test --format junit --output "$OUT/junit.xml" --test-output-dir "$OUT/maestro" "$FILE" ) > "$OUT/maestro.log" 2>&1 || status=1
grep -E "^\[(Passed|Failed)\]" "$OUT/maestro.log" | sed -E 's/ \(.*//' || true # details stay in the sealed artifact
if [ "${PERF:-}" = 1 ]; then
  kill "$PERF_PID" > /dev/null 2>&1 || true
  node runner/perf-gfx.mjs dump flow > /dev/null 2>&1 || true
  node runner/perf-gfx.mjs report || true
fi
adb logcat -d -t 2000 '*:E' | grep -iE "ReactNative|AndroidRuntime|FATAL|$APP_ID" | tail -200 > "$OUT/logcat-errors.txt" || true
verdict $status
