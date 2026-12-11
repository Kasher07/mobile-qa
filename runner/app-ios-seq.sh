#!/usr/bin/env bash
# iOS on one Mac (Codemagic M2): boots one simulator, warms its TLS trust, installs the prepared .app, then runs the
# light-mode flows in a single Maestro session (one XCTest driver start instead of one per flow) and the dark +
# largest-text flows after switching the simulator's look. SHARDS: JSON list of {flow, pass}. Results in
# out/ios-light-<flow> / out/ios-dark-<flow>, one folder per flow like the GitHub shards. A shard with pass "widgets" runs
# the widget step (runner/app-widgets.mjs) after the light flows, before the simulator switches to dark + largest text.
# Env switches, both off on Codemagic (its behaviour is unchanged):
#   APP_QA_EACH=1     every flow gets its own Maestro run (own driver start, junit.xml, maestro/, maestro.log, checks.txt in
#                     out/ios-<pass>-<flow>) instead of one session split afterwards: the GitHub shards (.github/workflows/app-qa.yml)
#                     pack several flows into one job, and a flow that breaks Maestro must not take the next ones with it.
#   JUNIT_VERDICT=1   a failed flow is a test result in its junit.xml (read by summarize), not a failed step: exit 0 when every
#                     flow folder has a junit.xml, else 1 (Maestro itself broke), as runner/app-ios.sh does.
#   APP_QA_FLOW_TIMEOUT=<s>   (each mode) one Maestro run is killed after this long (default 480, or the "timeout" the tool put on the flow in
#                     SHARDS: 2.5 x the time the flow passed in before, floor 480, cap 1200: bin/app-qa-shards.mjs flowTimeoutSeconds;
#                     the variable, when set, wins for every flow). A timeout, or a driver that did not
#                     start, shuts the simulator down, boots it again and retries the flow once ("infra-retry" in its checks.txt); a
#                     retry that hangs too gets a synthetic junit.xml with the failure "infra: timeout", so every flow has a verdict.
#   APP_QA_SHARD_MINUTES=<n>  (each mode) overall deadline of the shard (default 50, under the job's timeout-minutes 60): flows not
#                     started by then get a "not-run" file and no junit.xml, and the script ends so the Seal step has real content.
#   WARM_FILE=<path>  the workflow warmed the simulator's TLS trust in the background: wait for that file (at most 2 min)
#                     instead of warming here.
set -uo pipefail
APP=$(find "$APP_READY" -maxdepth 1 -name "*.app" | head -1)
[ -n "$APP" ] || { echo "no prepared .app"; exit 1; }
FLOWS="$APP_READY/.maestro"
LIGHT=($(node -e 'for (const s of JSON.parse(process.env.SHARDS)) if (s.pass === "light" && /^[A-Za-z0-9._-]+$/.test(s.flow)) console.log(s.flow)')) # macOS bash 3.2 has no mapfile; flow names have no spaces
DARK=($(node -e 'for (const s of JSON.parse(process.env.SHARDS)) if (s.pass === "dark" && /^[A-Za-z0-9._-]+$/.test(s.flow)) console.log(s.flow)'))
UDID=$(xcrun simctl list devices available -j | node runner/app-ios-device.mjs) || exit 1
xcrun simctl boot "$UDID" || true
xcrun simctl bootstatus "$UDID" -b > /dev/null
xcrun simctl ui "$UDID" appearance light
# A freshly booted simulator's trust daemon is cold: the app's first HTTPS handshake was cancelled in certificate
# verification (2026-11-23, -1200). One HTTPS page in Safari warms it.
if [ -n "${WARM_FILE:-}" ]; then
  for _ in $(seq 1 60); do [ -f "$WARM_FILE" ] && break; sleep 2; done
else
  xcrun simctl openurl "$UDID" https://www.apple.com > /dev/null 2>&1 || true
  sleep 6
  xcrun simctl terminate "$UDID" com.apple.mobilesafari > /dev/null 2>&1 || true
fi
xcrun simctl install "$UDID" "$APP"
status=0
FLOW_TIMEOUT=${APP_QA_FLOW_TIMEOUT:-480}
# The limit of one flow: the env value when set, else the "timeout" (seconds, 60..3600) of its entry in SHARDS, else FLOW_TIMEOUT.
flow_limit() { # $1 = light|dark, $2 = flow name
  [ -n "${APP_QA_FLOW_TIMEOUT:-}" ] && { echo "$FLOW_TIMEOUT"; return; }
  local t; t=$(node -e 'const s = JSON.parse(process.env.SHARDS).find((x) => x.pass === process.argv[1] && x.flow === process.argv[2]); const t = Number(s && s.timeout); console.log(t >= 60 && t <= 3600 ? Math.round(t) : "")' "$1" "$2" 2>/dev/null)
  echo "${t:-$FLOW_TIMEOUT}"
}
SHARD_END=$(( $(date +%s) + ${APP_QA_SHARD_MINUTES:-50} * 60 ))
# macOS has no GNU timeout: perl runs the command in its own process group and kills the group when the alarm rings (exit 124).
with_timeout() { # $1 = seconds, rest = command
  perl -e 'my $t = shift; my $pid = fork(); if (!$pid) { setpgrp(0, 0); exec @ARGV; exit 127 }
    $SIG{ALRM} = sub { kill "TERM", -$pid; select(undef, undef, undef, 3); kill "KILL", -$pid; waitpid($pid, 0); exit 124 };
    alarm $t; waitpid($pid, 0); my $s = $? & 127; exit($s ? 128 + $s : $? >> 8)' "$@"
}
verdict() { if [ -n "${JUNIT_VERDICT:-}" ]; then for d in out/ios-*-*/; do [ -s "${d}junit.xml" ] || { echo "no junit.xml in $d"; exit 1; }; done; exit 0; fi; exit "$1"; }
# A Maestro run that never produced a result because the machinery under it broke (the XCTest driver did not start, the simulator
# went away), not because the app failed a step.
infra_failure() { # $1 = exit code, $2 = result folder
  [ "$1" = 124 ] && return 0
  [ "$1" != 0 ] && [ ! -s "$2/junit.xml" ] && grep -qiE "unable to launch|failed to start .*driver|driver .*(did not start|not ready|timed out)|UNAVAILABLE|Connection refused|simulator .*(not booted|shut ?down)" "$2/maestro.log"
}
maestro_once() { # $1 = result folder, $2 = flow name, $3 = seconds the run may take; appends to maestro.log
  ( cd "$1" && with_timeout "$3" maestro --device "$UDID" test --format junit --output "$1/junit.xml" --test-output-dir "$1/maestro" "$FLOWS/$2.yaml" ) >> "$1/maestro.log" 2>&1
}
synthetic_junit() { # $1 = result folder, $2 = flow name, $3 = failure text
  printf '<?xml version="1.0" encoding="UTF-8"?>\n<testsuites><testsuite name="%s" tests="1" failures="1"><testcase id="%s" name="%s" classname="%s" status="ERROR"><failure>%s</failure></testcase></testsuite></testsuites>\n' "$2" "$2" "$2" "$2" "$3" > "$1/junit.xml"
}
run_each() { # $1 = light|dark, $2.. = flow names; one Maestro run per flow, straight into its own result folder
  local pass="$1"; shift
  for f in "$@"; do
    local dir="$PWD/out/ios-$pass-$f"; mkdir -p "$dir"
    local left=$(( SHARD_END - $(date +%s) ))
    if [ "$left" -le 30 ]; then # the shard deadline: this flow does not start
      echo "not-run: the shard deadline of ${APP_QA_SHARD_MINUTES:-50} min was reached" > "$dir/not-run"
      echo "not-run: $pass $f"; status=1; continue
    fi
    local flow_max; flow_max=$(flow_limit "$pass" "$f")
    local limit=$flow_max; [ "$left" -lt "$limit" ] && limit=$left
    : > "$dir/maestro.log"
    maestro_once "$dir" "$f" "$limit"; local rc=$?
    if infra_failure "$rc" "$dir"; then
      echo "infra-retry: $pass $f (exit $rc)"
      echo "infra-retry: $pass $f exit $rc, simulator restarted once" >> "$dir/infra.txt"
      echo "--- infra-retry (exit $rc): simulator shut down and booted again ---" >> "$dir/maestro.log"
      xcrun simctl shutdown "$UDID" >> "$dir/maestro.log" 2>&1 || true
      xcrun simctl boot "$UDID" >> "$dir/maestro.log" 2>&1 || true
      xcrun simctl bootstatus "$UDID" -b >> "$dir/maestro.log" 2>&1 || true
      rm -rf "$dir/junit.xml" "$dir/maestro"
      left=$(( SHARD_END - $(date +%s) )); limit=$flow_max; [ "$left" -lt "$limit" ] && limit=$left
      if [ "$limit" -gt 60 ]; then maestro_once "$dir" "$f" "$limit"; rc=$?; else rc=124; fi
      if infra_failure "$rc" "$dir"; then
        echo "infra-retry failed: $pass $f (exit $rc)" >> "$dir/infra.txt"
        synthetic_junit "$dir" "$f" "infra: timeout (exit $rc, after one simulator restart)"
      fi
    fi
    [ "$rc" = 0 ] || status=1
    grep -E "^\[(Passed|Failed)\]" "$dir/maestro.log" | sed -E 's/ \(.*//' || true
  done
}
run_pass() { # $1 = light|dark, $2.. = flow names; one Maestro session, results split per flow afterwards
  if [ -n "${APP_QA_EACH:-}" ]; then run_each "$@"; return; fi
  local pass="$1"; shift
  local dir="$PWD/out/ios-$pass-session"; mkdir -p "$dir"
  local files=(); for f in "$@"; do files+=("$FLOWS/$f.yaml"); done
  ( cd "$dir" && maestro --device "$UDID" test --format junit --output "$dir/junit.xml" --test-output-dir "$dir/maestro" "${files[@]}" ) > "$dir/maestro.log" 2>&1 || status=1
  grep -E "^\[(Passed|Failed)\]" "$dir/maestro.log" | sed -E 's/ \(.*//' || true
  node runner/app-split-junit.mjs "$dir" "$pass" "$PWD/out" "$@"
}
WIDGETS_STEP=$(node -e 'console.log(JSON.parse(process.env.SHARDS).some((s) => s.pass === "widgets") ? "yes" : "")')
[ ${#LIGHT[@]} -eq 0 ] && [ ${#DARK[@]} -eq 0 ] && [ -z "$WIDGETS_STEP" ] && { echo "no flows to run"; exit 1; }
[ ${#LIGHT[@]} -gt 0 ] && run_pass light "${LIGHT[@]}"
if [ -n "$WIDGETS_STEP" ]; then
  mkdir -p "$PWD/out/ios-widgets-home"
  if [ -n "${APP_QA_EACH:-}" ] && [ $(( SHARD_END - $(date +%s) )) -le 120 ]; then
    echo "not-run: the shard deadline was reached" > "$PWD/out/ios-widgets-home/not-run"; status=1
  else
    # The step caps itself at 20 min (WIDGETS_BUDGET_S); the outer limit is the backstop and never passes the shard deadline.
    WLIM=1260; [ -n "${APP_QA_EACH:-}" ] && [ $(( SHARD_END - $(date +%s) )) -lt "$WLIM" ] && WLIM=$(( SHARD_END - $(date +%s) ))
    OUT="$PWD/out/ios-widgets-home" UDID="$UDID" FLOWS="$FLOWS" WIDGETS_BUDGET_S=$(( WLIM - 60 )) with_timeout "$WLIM" node runner/app-widgets.mjs ios > "$PWD/out/ios-widgets-home/maestro.log" 2>&1 || status=1
  fi
  grep -E "^\[widgets" "$PWD/out/ios-widgets-home/maestro.log" | sed -E 's/ - .*//' || true
  xcrun simctl ui "$UDID" appearance light
fi
DATA=$(xcrun simctl get_app_container "$UDID" "$APP_ID" data 2>/dev/null)
{ du -sk "$APP" | awk '{print "app_kb=" $1}'
  xcrun simctl list devices | grep "$UDID" | sed 's/^ */device=/'
  # What the selector chose from (runner/app-ios-device.mjs): a run on an odd device (2026-12-11: "iPhone Duo") is then readable from checks.txt
  xcrun simctl list devices available | sed -n 's/^ *\(iPhone[^(]*[^ (]\) (.*/available_iphone=\1/p'
  if [ -n "$DATA" ] && [ -d "$DATA/Documents/bible" ]; then
    echo "bible_dir_backup_excluded=$(xattr -p com.apple.metadata:com_apple_backup_excludeItem "$DATA/Documents/bible" >/dev/null 2>&1 && echo yes || echo no)"
  fi
} > "$PWD/out/ios-checks.txt"
if [ ${#DARK[@]} -gt 0 ]; then
  xcrun simctl ui "$UDID" appearance dark
  xcrun simctl ui "$UDID" content_size accessibility-extra-extra-extra-large
  xcrun simctl terminate "$UDID" "$APP_ID" || true
  run_pass dark "${DARK[@]}"
fi
if [ -n "${APP_QA_EACH:-}" ]; then for d in out/ios-*-*/; do cp out/ios-checks.txt "${d}checks.txt"; [ -f "${d}infra.txt" ] && cat "${d}infra.txt" >> "${d}checks.txt"; [ -f "${d}not-run" ] && cat "${d}not-run" >> "${d}checks.txt"; done; fi
verdict $status
