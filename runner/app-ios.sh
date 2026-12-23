#!/usr/bin/env bash
set -uo pipefail
[[ "${FLOW:-}" =~ ^[A-Za-z0-9._-]+$ ]] || { echo "bad FLOW"; exit 1; }
PASS="${PASS:-light}"; [[ "$PASS" =~ ^(light|dark|widgets)$ ]] || { echo "bad PASS"; exit 1; }
OUT="$PWD/out/ios-$PASS-$FLOW"; mkdir -p "$OUT"
APP=$(find "$RUNNER_TEMP/ready" -maxdepth 1 -name "*.app" | head -1)
[ -n "$APP" ] || { echo "no prepared .app"; exit 1; }
FILE="$RUNNER_TEMP/ready/.maestro/$FLOW.yaml"; [ "$PASS" = widgets ] || [ -f "$FILE" ] || { echo "no flow $FLOW"; exit 1; }
du -sk "$APP" | awk '{print "app_kb=" $1}' > "$OUT/checks.txt"
UDID=$(xcrun simctl list devices available -j | node runner/app-ios-device.mjs) || exit 1
xcrun simctl boot "$UDID" || true
xcrun simctl bootstatus "$UDID" -b > /dev/null
# Every run shows the same status bar, so screenshots can be compared and used in a store listing.
xcrun simctl status_bar "$UDID" override --time 9:41 --dataNetwork wifi --wifiMode active --wifiBars 3 --cellularMode active --cellularBars 4 --batteryState charged --batteryLevel 100 || true
xcrun simctl list devices | grep "$UDID" | sed 's/^ */device=/' >> "$OUT/checks.txt"
xcrun simctl list devices available | sed -n 's/^ *\(iPhone[^(]*[^ (]\) (.*/available_iphone=\1/p' >> "$OUT/checks.txt"
if [ "$PASS" = dark ]; then
  xcrun simctl ui "$UDID" appearance dark
  xcrun simctl ui "$UDID" content_size accessibility-extra-extra-extra-large
else
  xcrun simctl ui "$UDID" appearance light
fi
xcrun simctl install "$UDID" "$APP"
# The workflow warmed the simulator's TLS trust in the background after boot; wait for it (at most 2 min).
for _ in $(seq 1 60); do [ -f "$RUNNER_TEMP/warm" ] && break; sleep 2; done
# JUnit carries flow failures. Missing JUnit means the runner itself needs investigation.
verdict() { if [ -s "$OUT/junit.xml" ]; then [ "$1" = 0 ] || echo "flow failed: verdict in junit.xml"; exit 0; fi; exit "$1"; }
status=0
if [ "$PASS" = widgets ]; then
  OUT="$OUT" UDID="$UDID" FLOWS="$RUNNER_TEMP/ready/.maestro" node runner/app-widgets.mjs ios > "$OUT/maestro.log" 2>&1 || status=1
  grep -E "^\[widgets" "$OUT/maestro.log" | sed -E 's/ - .*//' || true
  verdict $status
fi
( cd "$OUT" && maestro --device "$UDID" test --format junit --output "$OUT/junit.xml" --test-output-dir "$OUT/maestro" "$FILE" ) > "$OUT/maestro.log" 2>&1 || status=1
grep -E "^\[(Passed|Failed)\]" "$OUT/maestro.log" | sed -E 's/ \(.*//' || true # details stay in the sealed artifact
DATA=$(xcrun simctl get_app_container "$UDID" "$APP_ID" data 2>/dev/null)
if [ -n "$DATA" ] && [ -d "$DATA/Documents/bible" ]; then
  { echo "bible_files=$(ls "$DATA/Documents/bible" | tr '\n' ' ')"
    echo "bible_dir_backup_excluded=$(xattr -p com.apple.metadata:com_apple_backup_excludeItem "$DATA/Documents/bible" >/dev/null 2>&1 && echo yes || echo no)"
    for f in "$DATA"/Documents/bible/*.db; do echo "file_backup_excluded $(basename "$f")=$(xattr -p com.apple.metadata:com_apple_backup_excludeItem "$f" >/dev/null 2>&1 && echo yes || echo no)"; done
  } >> "$OUT/checks.txt"
fi
verdict $status
