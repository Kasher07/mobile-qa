# mobile-qa

Real-phone checks on GitHub Actions, three tools in one repo:

- `bin/mobile-qa.mjs`: screenshots and a layout probe of web pages on iOS (Safari on the Simulator, macOS runner) and Android (Chrome on the emulator, Linux runner).
- `bin/app-qa.mjs`: Maestro flows of an Expo app on real release builds (Android on the GitHub emulator, iOS on Codemagic or GitHub macOS shards).
- `bin/store-ios.mjs`: iOS/Android store builds with `eas build --local` on a hosted Mac.

Needs Node 22+ (`npm ci`) and the `gh` account `Kasher07`. Check: `npm run check` (syntax of every .mjs and .sh, core tests in `checks/core.test.mjs`, `bash -n`). Ship: `npm run ship` = check, `checks/smoke.mjs`, then push to main (`-- --dry-run` skips the push).
The runners only run on GitHub, so after a runner change do one live run.

Exit codes: 0 ok, 1 a problem was found (failed flow, overflow, red verdict), 2 could not check (bad input, no verdict), app-qa also 75 = service or runner not available (never a pass).

## Web pages

```bash
node bin/mobile-qa.mjs https://example.com https://example.com/pricing [--platforms ios,android] [--out DIR]
```

Each page gets up to N scroll positions, a layout probe (horizontal overflow and its elements, small tap targets, viewport meta, HTTP status) and, on Android, JS errors, console errors and failed requests.
The client dispatches `.github/workflows/mobile-qa.yml`, waits, downloads the artifacts and deletes the run. Only public URLs are accepted (no localhost, private IPs, credentials or secret-looking query parameters).
`--ios-mode openurl` takes screenshots only (fallback when WebDriver misbehaves).

## Flows: scripted steps

```bash
node bin/mobile-qa.mjs --steps flows.json [--steps more.json] [--allow-post /api/rpc] [--allow-writes "<reason>"] [--platforms ios,android]
kit-qa exec <site> -- node bin/mobile-qa.mjs --private --steps flows.json   # signed-in pages: start is a path, steps travel sealed
```

With `--steps` the default platform is Android; ask for iOS explicitly (it is slower and its guard is only a page script). A file holds up to 6 flows (name, `start`, up to 60 steps, at most 20 kB). A screenshot is taken after every step and on a failure. Sample:

```json
{ "flows": [ { "name": "search", "start": "https://example.com/", "steps": [
  { "tap": "#search" },
  { "type": { "selector": "#q", "text": "hello", "clear": true } },
  { "key": "Enter" },
  { "expect": { "selector": ".result", "visible": true } },
  { "shot": "results" },
  { "back": true } ] } ] }
```

| step | meaning |
|------|---------|
| `{"tap": "#go"}` / `{"tap": {"text": "Save"}}` | CSS selector, or the deepest element whose visible text contains the text |
| `{"type": {"selector", "text", "clear"}}` | focus the field, type |
| `{"longpress": {"on": ".card", "ms": 600}}` | hold 300..3000 ms; `on` is a selector, `{"text"}` or a point `[x, y]` |
| `{"key": "Enter"}` | Enter, Tab, Backspace, Escape |
| `{"back": true}` / `{"forward": true}` | browser history |
| `{"scroll": {"to": "#x"}}` / `{"scroll": {"by": 600}}` | into view / pixels |
| `{"swipe": {"on": ".carousel", "direction": "left"}}` | or `{"from": [0.8, 0.5], "to": [0.2, 0.5]}` as fractions of the screen |
| `{"wait": {"selector": "#x", "state": "visible"}}` / `{"wait": {"ms": 500}}` | wait (max 20 s / 10 s); `state` is `visible` or `gone`; optional `timeout` in ms |
| `{"expect": {"selector": "#x", "visible": true}}` | also `"count": 3`, `"inViewport": true` |
| `{"shot": "name"}` | an extra named screenshot |

Selectors are plain CSS only (no `text=`, `xpath=`, `>>`, `:has-text`) and are data, never evaluated. Limits: 30 s per step, 4 min per flow, 6 flows. A failed step or `expect` stops its flow and is an issue (exit 1). Output: `<out>/<run>/<platform>/flows/<name>/summary.md` plus the screenshots.

Platforms: on Android taps and swipes are real touches (`adb input`), typing sends DevTools key events. On iOS everything goes through WebDriver (synthesized click, script scroll, typing checked against the field value); the summary flags "NOT a finger" / "NOT typed" when it had to fall back, so on iOS a flow proves the page logic, not finger or keyboard behaviour. A flow that allows any POST is never retried (the page would load twice).

**Writes: default NO WRITES.** Android aborts every non-GET/HEAD/OPTIONS request to any origin at context level, blocks service workers and closes WebSockets (fail closed). iOS has no interception: a page-script guard stops fetch/XHR/sendBeacon/form/WebSocket writes after each document loads, with known holes (requests during load, references the page captured earlier, popups, workers). `--allow-writes "<reason>"` (or `"allowWrites"` in a file) turns it off for the flow and prints the reason; only for a repo's own test paths. `KITQA_NO_WRITES=1` (set by kit-qa for minted sessions) refuses it, and flows then run on Android only.

**Read-style POSTs.** `"allowPost": ["/api/rpc"]` or `--allow-post <path>` lets POST through for RPC endpoints that READ: same origin as the start page, exact path, fetch/XHR only, at most 5 paths; every allowed request is counted in the summary (iOS counts are a lower bound). Never list a path whose POST can change data; read the handler first.

Public mode: the steps are a public workflow input, so no text, selector, name or reason may look like a secret or personal data (heuristic check: never put a real secret in a public file).

## Private pages (kit-qa sites)

```bash
kit-qa exec <site> -- node bin/mobile-qa.mjs --private /#sales /#inventory [--platforms ios,android]
```

Shows signed-in pages on the real phones. Takes 5-20 min: run it in the background (`kit-heavy`). One private call at a time (a lock file and one repo secret). Results go to `D:/Kit/tmp_research/mobile-qa-private/<run id>` and show real admin data: delete that folder after looking.

Only paths on the site's own origin are accepted. The 2 h QA session cookies of the host are sealed with a fresh AES-256-GCM key kept in the repo secret `PRIVATE_QA_KEY` and only ciphertext is sent as the workflow input `private_job`; the runner seals every result. The client unseals locally, scans the run log and artifact for leaks, deletes the run and replaces the secret with random bytes first thing when cleaning up (also on failure or Ctrl-C). The log prints page numbers and fixed messages only; a hostname in the log or a readable marker in the artifact makes the call exit 2. Android blocks same-origin writes and dialogs; **iOS does not block writes in plain page loads**, so do not call it read-only. Third-party scripts inside the admin page run with the QA session. `MOBILE_QA_REF=<branch>` runs that branch's workflow.

## Store builds (bin/store-ios.mjs)

```bash
EXPO_TOKEN=... node bin/store-ios.mjs --app <expo project dir> [--profile production] [--lane auto|github|codemagic]
```

`eas build --local` + `eas submit` on a hosted Mac with the credentials stored on EAS (TestFlight). GitHub lane (workflow `eas-store-ios`, runner `xcode-27`) first; with `--lane auto` a job not picked up within `--github-queue-min` (15) minutes is cancelled and Codemagic builds instead. `--platform android` builds a signed .aab on Codemagic (comes back sealed as `<out>/app.aab`); `--no-submit` (Codemagic) returns the .ipa as `<out>/app.ipa`. `--xcode` must match EAS's image (SDK 58 needs Xcode 27). The temporary release is `store-*`, so it does not hold app-qa's lock.

## App QA (bin/app-qa.mjs)

```bash
node bin/app-qa.mjs --app <expo project dir> [--changed | --flows a,b [--dark a,b]] [--platforms ios,android] [--ios background|wait] [--ios-on codemagic|codemagic:<n>|github] [--ios-device iphone|iphone-max|ipad] [--ios-shards N] [--widgets all|Name,...] [--full] [--max-min N] [--out DIR]
```

Two calls run at once: each takes a free slot (`SLOTS` in `bin/app-qa-lib.mjs`: its own workflow file, repository key and release prefix), a third one waits 25 min for one (`APP_QA_LOCK_WAIT_MIN`). Android always runs on the GitHub emulator (one job per flow). iOS picks a runner before every run: the idle **Codemagic account** with the most free minutes (500/month and one build at a time per account; accounts are `codemagic[-<n>].json` + `.token` in `%LOCALAPPDATA%/kit-app-qa`; `bin/app-qa-pool.mjs` decides) with at least 45 left, otherwise **GitHub macOS shards** (flows packed into at most `--ios-shards` jobs, balanced by the last run's durations), never a queue. `--ios-on` forces a lane. A background iOS run records its account in its state file; the wait ends after 60 min at most. `--max-min N` makes the call cancel its own run and exit 2 after N minutes (give N a few minutes less than the caller's own limit).

`--changed` compares the app files with the last passing run of each platform through `.maestro/flows-map.json` (`ignore`, `all`, `rules`, `dark`) and prints one line saying what runs and why (`--lang vi`, `--plan-only` prints it and stops). Only ignored files or nothing changed means no run. `--ios-when risk` starts iOS now only when something iOS-specific changed (`ios.paths`, `ios.content` in the map, a changed flow, or no earlier iOS pass); otherwise iOS is deferred and the next `--ios-when always` call runs everything changed since the last iOS pass. `--ios wait` is a gate and is never deferred. `--unit-covered` only drops files the map lists in `unitOnly`.

`--widgets` adds one step per platform that puts the app's `expo-widgets` widgets on the device and photographs them (`runner/app-widgets.mjs`; results in `<out>/<platform>-widgets-home/`). Android binds the real widgets through a small host app (`runner/widget-host`) in light and dark. iOS drives SpringBoard with Maestro and is unproven.

Packages: the app's lockfile decides (`runner/app-install.sh`): `pnpm-lock.yaml` installs with the pnpm of its `packageManager`, `package-lock.json` with `npm ci`. The `EXPO_USE_*` variables of the release profile in the app's `eas.json` are set for the build, as EAS does.

Caches: downloads six at a time; npm, pnpm, Gradle, CocoaPods and Maestro caches. Anything the app's code went into (ccache, Gradle build cache) is stored only as ONE encrypted file (`runner/app-cache.mjs`, key `app-qa-cache.key` in the kit folder, repo secret `APP_QA_CACHE_KEY`), never as a directory. No key or a cache that does not open means a cold build, never a failed one. `eas-store-ios.yml` uses the same cache through `runner/pod-ccache.sh`.
