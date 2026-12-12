#!/usr/bin/env node
// app-qa: run an Expo app's Maestro flows on real release builds: Android on the GitHub emulator (one job per flow,
// in parallel) in the public repo Kasher07/mobile-qa, iOS on a Codemagic Mac mini M2 (all flows in one simulator
// session) or on GitHub Mac shards. Which one: bin/app-qa-pool.mjs asks every Codemagic account (kit folder:
// codemagic.json, codemagic-2.json, ...) whether it is idle and has minutes left; none does (or none is configured) =
// GitHub shards, never a queue.
//
// Usage: node bin/app-qa.mjs --app <expo project dir> [--changed | --flows a,b [--dark a,b]] [--platforms ios,android]
//        [--ios background|wait] [--ios-on codemagic|codemagic:<n>|github] [--full] [--out DIR] [--app-id <id>] [--keep]
//        [--widgets all|Name,...] [--perf] [--max-min N] [--ios-shards N] [--ios-device iphone|ipad]
//   --max-min N  (env APP_QA_MAX_MIN) stop this call by itself after N minutes, lock wait included: it cancels its own run, gives the
//              lock back and exits 2 ("could not check"). A caller that kills the call at its own time limit leaves the run and the
//              lock behind (PTH 2026-12-03); give N a few minutes less than that limit.
//   --ios-shards N  (env APP_QA_IOS_SHARDS, default 4) iOS on GitHub: pack the flows into at most N macOS jobs, each booting one
//              simulator, installing the app once and running its flows one after another (a job of its own per flow paid ~9 min of Mac
//              setup each, and GitHub starts only ~4 macOS jobs at once). Balanced by the flow durations of the last run (kept in
//              the kit folder), an even split before that. Codemagic runs every flow in one session and ignores it.
//   --perf     Android only, off by default: frame times of the flows from `dumpsys gfxinfo` (janky %, p50/p90/p95/p99, slow UI /
//              draw counts): the whole flow, plus every label the flow asks for with
//              `- evalScript: ${http.get('http://127.0.0.1:18765/reset?label=x')}` ... `/dump?label=x`. It also puts the
//              emulator's animation scales back to 1.0 (the CI emulator has 0, which Reanimated reads as "reduce motion").
//              It also measures COLD START before the flow: the first launch after install, then 5 cold starts (am start -W
//              TotalTime/WaitTime, plus every "<X>PERF mark=<name> ms=<n>" line the app logs to ReactNativeJS): perf/startup.json.
//              Results: <out>/android-<pass>-<flow>/perf/{perf.json,startup.json,perf.md,gfxinfo-<label>.txt}; the summary prints them.
//              How: runner/perf-gfx.mjs, runner/perf-start.mjs, runner/app-android.sh.
//   --changed  only the flows the files changed since that platform's last passing run need (.maestro/flows-map.json);
//              nothing changed that a flow covers = no run at all
//   --flows    these flows (light), --dark these again in dark mode with the largest text
//   (neither)  every flow + .maestro/dark-flows.txt (before a store build)
//   --ios-when risk|always   with --changed and --ios background: "risk" starts iOS now only when something iOS-specific
//              changed (flows-map.json "ios" rule); otherwise iOS waits for the next call that says "always" (a land step or a
//              release), which runs every iOS flow for everything changed since iOS last passed. Default always.
//   --unit-covered a,b   changed files (relative to the app) that a unit test green in this run imports directly: only
//              those the map names in "unitOnly" are then skipped (see splitByCoverage in bin/app-qa-select.mjs)
//   --lang vi|en   language of the one-line decision this tool prints
//   --plan-only   print what would run (flows, lane decision line) and stop: nothing packed, started or written
//   --ios      background (default): wait for Android only; iOS finishes in a detached process and the next call
//              prints its result; wait: wait for both (store builds)
//   --widgets all|Name,...   also put the app's home-screen widgets (expo-widgets in app.json) on the device and photograph
//              them in light and dark (iOS also Tinted, plus lock-screen widgets, best effort): one extra step per platform
//              after the app ran once. Alone (no --flows/--changed) it runs only that step. Optional app flows:
//              .maestro/widgets/setup.yaml (first run of the app) and .maestro/widgets/after.yaml (runs on the screen with
//              the widgets, e.g. press a widget button and check the app). How: runner/app-widgets.mjs.
// Speed: a JS-only change (same Expo fingerprint and media files as a build kept on this machine) reuses that build
// and replaces only the JS (no Xcode/Gradle); --full forces a native build.
// The app (git-tracked + untracked-not-ignored files, so uncommitted work is tested) is packed, encrypted with a fresh
// AES-256-GCM key (repo secret APP_QA_KEY / a Codemagic build variable) and uploaded as a temporary release asset:
// nothing readable of the app stays in the public repo. Exit: 0 passed (or nothing to run), 1 a flow failed, 2 error / no verdict,
// 75 unavailable (GitHub cannot take the run: no login, workflow off, no runner). Phases: preflight -> dispatch -> wait -> collect
// (bin/app-qa-phases.mjs); verdicts.json in the out folder keeps every shard verdict.
import { execFile, execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { cacheKeyHex, downloadAll, callDeadline, cancelledFromOutside, clearStaleResults, evidenceJobs, neverStartedJobs, noteQueued, rerunDecision, summarizeFlows, timedOutJobs, unacquiredJobs, codemagic, codemagicConfigs, kitDir, lockHolder, makeLog, NO_RUN_SUFFIX, orphanedLocks, releaseTime, openArtifacts, seal, sleep, tarBin } from './app-qa-lib.mjs';
import { markIosResultSeen, readUnseenIosResults } from './app-qa-ios-results.mjs';
import { chooseIosLane, parseIosOn } from './app-qa-pool.mjs';
import { changedSince, describeDecision, fileMapHash, iosRisk, moveLastPass, readLastPass, readPendingIos, snapshot, splitByCoverage, writePendingIos } from './app-qa-select.mjs';
import { checkIosDevice } from '../runner/app-ios-device.mjs';
import { badShardIds, describeGroups, iosGroupsInput, packShards, parseShardCount, readFlowTimes, recordFlowTimes, withFlowTimeouts } from './app-qa-shards.mjs';
import { findShell, mediaHash, nativeFingerprint, shellKey, storeShell } from './app-qa-shell.mjs';
import { widgetPlan, widgetPlatforms } from './app-qa-widgets.mjs';
import { EXIT, UnavailableError, exitCodeOfError, finalExitCode, phaseClock, preflight, retryInfraOnce, storeGateMissing } from './app-qa-phases.mjs';

const REPO = process.env.MOBILE_QA_REPO || 'Kasher07/mobile-qa';
const ACCOUNT = process.env.MOBILE_QA_ACCOUNT || 'Kasher07';
const WORKFLOW = 'app-qa.yml';
const log = makeLog('app-qa');
const FLOWS_RE = /^[A-Za-z0-9._-]+(,[A-Za-z0-9._-]+)*$/;

function parseArgs(argv) {
  const o = { app: null, platforms: 'ios,android', out: null, appId: null, keep: false, iosRunner: 'macos-26', flows: null, dark: null, changed: false, full: false, iosOn: null, ios: 'background', iosWhen: 'always', unitCovered: null, lang: 'en', planOnly: false, widgets: null, perf: false, iosShards: null, iosDevice: 'iphone' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--app') o.app = argv[++i];
    else if (a === '--platforms') o.platforms = argv[++i];
    else if (a === '--out') o.out = argv[++i];
    else if (a === '--app-id') o.appId = argv[++i];
    else if (a === '--ios-runner') o.iosRunner = argv[++i];
    else if (a === '--keep') o.keep = true;
    else if (a === '--flows') o.flows = argv[++i];
    else if (a === '--dark') o.dark = argv[++i];
    else if (a === '--changed') o.changed = true;
    else if (a === '--full') o.full = true;
    else if (a === '--ios-on') o.iosOn = argv[++i];
    else if (a === '--ios') o.ios = argv[++i];
    else if (a === '--ios-when') o.iosWhen = argv[++i];
    else if (a === '--unit-covered') o.unitCovered = argv[++i];
    else if (a === '--lang') o.lang = argv[++i];
    else if (a === '--plan-only') o.planOnly = true;
    else if (a === '--widgets') o.widgets = argv[++i];
    else if (a === '--perf') o.perf = true;
    else if (a === '--ios-device') o.iosDevice = checkIosDevice(argv[++i]);
    else if (a === '--ios-shards') o.iosShards = argv[++i];
    else if (a === '--max-min') o.maxMin = argv[++i];
    else throw new Error('unknown option ' + a);
  }
  if (!o.app) throw new Error('--app <expo project dir> is required');
  if (!/^(ios|android|ios,android|android,ios)$/.test(o.platforms)) throw new Error('--platforms must be ios, android or ios,android');
  for (const k of ['flows', 'dark']) if (o[k] != null && o[k] !== 'none' && !FLOWS_RE.test(o[k])) throw new Error('--' + k + ' takes flow names without .yaml, comma-separated');
  parseIosOn(o.iosOn);
  if (!/^(background|wait)$/.test(o.ios)) throw new Error('--ios must be background or wait');
  if (!/^(risk|always)$/.test(o.iosWhen)) throw new Error('--ios-when must be risk or always');
  if (!/^(vi|en)$/.test(o.lang)) throw new Error('--lang must be vi or en');
  if (o.changed && o.flows) throw new Error('--changed and --flows exclude each other');
  o.iosShards = parseShardCount(o.iosShards ?? process.env.APP_QA_IOS_SHARDS);
  if (o.maxMin != null && !(Number(o.maxMin) > 0)) throw new Error('--max-min takes a number of minutes');
  if (o.perf && !o.platforms.includes('android')) throw new Error('--perf measures the Android emulator: add android to --platforms');
  if (o.widgets != null && !/^(all|[A-Za-z0-9_]+(,[A-Za-z0-9_]+)*)$/.test(o.widgets)) throw new Error('--widgets takes all or widget names, comma-separated');
  return o;
}

// An error thrown before the main try block (a refused file, a bad app.json, a bad option) is "could not check" (2), never Node's default
// exit 1, which callers read as "a flow failed" (PTH 2026-12-02: certs/ota-certificate.pem, 13 reds with no flow result).
process.on('uncaughtException', (e) => { console.log('[app-qa] error: ' + (e && e.message ? e.message : e)); process.exit(2); });
const opts = parseArgs(process.argv.slice(2));
const started = Date.now();
const deadlineAt = callDeadline(started, opts.maxMin ?? process.env.APP_QA_MAX_MIN);
const appDir = path.resolve(opts.app);
const appJson = JSON.parse(fs.readFileSync(path.join(appDir, 'app.json'), 'utf8')).expo;
const appId = opts.appId || appJson.ios?.bundleIdentifier || appJson.android?.package;
if (!/^[A-Za-z0-9.]+$/.test(appId || '')) throw new Error('cannot tell the app id; pass --app-id');
const maestroDir = path.join(appDir, '.maestro');
if (!fs.existsSync(maestroDir)) throw new Error('no .maestro folder in ' + appDir);
const flowNames = fs.readdirSync(maestroDir).filter((f) => f.endsWith('.yaml')).map((f) => f.slice(0, -5)).sort();
const readList = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split(/\s+/).filter(Boolean) : []);
const darkDefault = readList(path.join(maestroDir, 'dark-flows.txt'));
const flowMap = fs.existsSync(path.join(maestroDir, 'flows-map.json')) ? JSON.parse(fs.readFileSync(path.join(maestroDir, 'flows-map.json'), 'utf8')) : null;
const wplan = opts.widgets ? widgetPlan(appJson, opts.widgets) : null;
for (const f of [opts.flows, opts.dark].filter((x) => x && x !== 'none').join(',').split(',').filter(Boolean)) {
  if (!flowNames.includes(f)) throw new Error('no flow .maestro/' + f + '.yaml');
}

// ---- background iOS results nobody has read yet (every one, oldest first; a failure is never overwritten by a later run)
let previousIosFailed = false;
if (!opts.planOnly) {
  for (const entry of readUnseenIosResults(appId)) {
    const r = entry.rec;
    // A background iOS failure stops this call (exit 1) once, so a verify step or a commit notices it; the iOS
    // snapshot did not move, so --changed runs those iOS flows again.
    if (!r.ok) previousIosFailed = true;
    log('iOS of an earlier call (' + r.at + '): ' + (r.ok ? 'passed' : 'FAILED') + ' - ' + r.outDir);
    for (const l of r.lines || []) log('  ' + l.replace(/^\[app-qa ios\] /, ''));
    markIosResultSeen(entry);
  }
}

// ---- what to pack, and which flows each platform needs
const files = execFileSync('git', ['-C', appDir, 'ls-files', '-co', '--exclude-standard', '-z'], { encoding: 'utf8', maxBuffer: 64 << 20 })
  .split('\0').filter((f) => f && fs.existsSync(path.join(appDir, f)));
// Never ship credentials to a runner, even encrypted: build code there could read them.
const SECRETISH = /(^|\/)(\.env(\..*)?|.*\.(keystore|jks|p8|p12|pem|key|mobileprovision)|credentials\.json|google-services\.json|GoogleService-Info\.plist|.*service-account.*\.json)$/i;
// A .pem holding only certificates (no private key) is public by design, e.g. the expo-updates code-signing certificate
// that the app build must bundle (PTH mobile/certs/ota-certificate.pem): it is not a credential.
const publicCertOnly = (f) => {
  if (!/\.pem$/i.test(f)) return false;
  const text = fs.readFileSync(path.join(appDir, f), 'utf8');
  return /-----BEGIN CERTIFICATE-----/.test(text) && !/PRIVATE KEY|-----BEGIN (?!CERTIFICATE-----)/.test(text);
};
const risky = files.filter((f) => SECRETISH.test(f) && !publicCertOnly(f));
if (risky.length) throw new Error('refusing to send credential-like files: ' + risky.join(', ') + ' (ignore or move them)');
const current = snapshot(appDir, files);
const toShards = (light, dark) => [...light.map((flow) => ({ flow, pass: 'light' })), ...dark.map((flow) => ({ flow, pass: 'dark' }))];
const plan = {};
const covered = opts.unitCovered ? new Set(opts.unitCovered.split(',').filter(Boolean)) : null;
const decided = { skipped: [], noChange: true, deferred: [], iosWhy: '' };
// What each platform's plan was compared against (fileMapHash of its base; undefined = a full run, which proves everything).
// The last pass moves only while it still equals this, so a run that built on another run's pending content cannot move it
// when that run failed or has not finished.
const baseHash = {};
// A gate (--ios wait: land, store build) compares with the last pass only: a hung or killed background run cannot empty its plan.
const gate = opts.ios === 'wait';
for (const p of opts.platforms.split(',')) {
  if (opts.flows) plan[p] = toShards(opts.flows.split(','), opts.dark && opts.dark !== 'none' ? opts.dark.split(',') : []);
  else if (opts.changed) {
    const pending = p === 'ios' && !gate ? readPendingIos(appId) : null;
    const base = pending || readLastPass(appId, p);
    baseHash[p] = fileMapHash(base);
    const changes = changedSince(base, current);
    const split = splitByCoverage(flowMap, changes, flowNames, darkDefault, covered);
    const sel = { ...(p === 'ios' ? split.ios : split.android) };
    if (pending) sel.why += '; compared with the iOS run still in the background';
    if (opts.dark) sel.dark = opts.dark === 'none' ? [] : opts.dark.split(',');
    plan[p] = toShards(sel.light, sel.dark);
    if (changes === null || changes.length) decided.noChange = false;
    decided.skipped.push(...split.skipped);
    if (p === 'ios' && plan.ios.length) {
      const risk = iosRisk(flowMap, changes, appDir, opts.lang);
      decided.iosWhy = opts.iosWhen === 'risk' && opts.ios === 'background' ? risk : opts.lang === 'vi' ? 'bÆ°á»›c Ä‘áº©y/phÃ¡t hÃ nh' : 'land/release step';
      if (opts.iosWhen === 'risk' && opts.ios === 'background' && !risk) { decided.deferred = plan.ios; plan.ios = []; }
    }
    log(p + ': ' + (plan[p].length ? plan[p].map((s) => (s.pass === 'dark' ? 'dark ' : '') + s.flow).join(', ') : 'nothing to run') + ' (' + sel.why.slice(0, 300) + ')');
  } else if (wplan) plan[p] = [];
  else plan[p] = toShards(flowNames, opts.dark === 'none' ? [] : opts.dark ? opts.dark.split(',') : darkDefault);
}
// The widget step: one shard per platform that has widgets, after the flows (pass "widgets", runner/app-widgets.mjs).
if (wplan) {
  const wp = widgetPlatforms(wplan, Object.keys(plan));
  for (const p of wp) plan[p].push({ flow: 'home', pass: 'widgets' });
  log('widgets: ' + (wp.length ? wp.map((p) => p + ' ' + (p === 'android' ? wplan.android.join(', ') : [...wplan.ios.map((k) => k.name + ' ' + k.families.join('/')), ...wplan.lock.map((k) => k.name + ' (lock) ' + k.families.join('/'))].join(', '))).join('; ') : 'none on ' + opts.platforms));
}
const platforms = Object.keys(plan).filter((p) => plan[p].length);
if (opts.changed) {
  const names = (shards) => [...new Set(shards.map((x) => x.flow))];
  const d = describeDecision(opts.lang, {
    androidFlows: names(plan.android || []),
    ios: plan.ios?.length ? { mode: 'run', flows: names(plan.ios), why: decided.iosWhy, wait: gate } : decided.deferred.length ? { mode: 'defer', flows: names(decided.deferred) } : { mode: 'none', flows: [] },
    skipped: [...new Set(decided.skipped)], noChange: decided.noChange,
  });
  log(d.text);
  log('decision-code: ' + d.code);
}
if (opts.planOnly) { log('--plan-only: stopping before anything is packed or started'); process.exit(0); }
if (!platforms.length) { log('no flow covers what changed: nothing to run (' + Math.round((Date.now() - started) / 100) / 10 + ' s)'); process.exit(previousIosFailed ? 1 : 0); }

// The iOS lane (a Codemagic account or GitHub shards) is picked later, right before the build starts (after the wait for
// the lock, which can take minutes): until then iOS counts as a GitHub platform.
const cmConfigs = codemagicConfigs();
const force = parseIosOn(opts.iosOn);
if (force?.lane === 'codemagic' && !platforms.includes('ios')) log('--ios-on has no effect: no iOS flow to run');
if (force?.lane === 'codemagic' && platforms.includes('ios') && !cmConfigs.some((c) => !force.account || c.index === force.account)) {
  throw new Error('--ios-on ' + opts.iosOn + ' needs that Codemagic account (token and app id) in ' + kitDir());
}
let cmConf = null;
let ghPlatforms = platforms;
let ghShards = [];
let iosBackground = false;
const useLane = (conf) => {
  cmConf = conf;
  ghPlatforms = platforms.filter((p) => !(p === 'ios' && cmConf));
  ghShards = [...new Map(ghPlatforms.flatMap((p) => plan[p]).map((s) => [s.pass + s.flow, s])).values()];
  iosBackground = !!cmConf && opts.ios === 'background';
};
useLane(null);
// A snapshot says "everything that changed passed": only a --changed or full run, with the default dark pass, earns it.
// A widgets-only call ran no flow.
const savesSnapshot = !opts.flows && !opts.dark && !(opts.widgets && !opts.changed);

// Preflight, before anything is packed, locked or dispatched: a flow file that is missing is "could not check" (2); a GitHub that
// cannot take the run at all (no login, repo or workflow unreachable or disabled) is "unavailable" (75), never a verdict on the app.
let token = '';
let remoteProbe = { ok: true };
try { token = execFileSync('gh', ['auth', 'token', '--user', ACCOUNT], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(); } catch (e) { if (ghPlatforms.length) remoteProbe = { ok: false, why: 'no gh login for ' + ACCOUNT + ' (' + String(e.stderr || e.message).split('\n')[0].slice(0, 100) + ')' }; }
const env = { ...process.env, GH_TOKEN: token };
const gh = (args, o = {}) => execFileSync('gh', args, { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 << 20, ...o });
// Same, without blocking: the result downloads run side by side.
const ghAsync = (args) => new Promise((ok, fail) => execFile('gh', args, { env, encoding: 'utf8', maxBuffer: 256 << 20 }, (e, stdout, stderr) => (e ? fail(Object.assign(e, { stderr })) : ok(stdout))));
// The key goes through stdin, never the command line (other processes and audit logs can read argv).
if (remoteProbe.ok && ghPlatforms.length) { // an all-Codemagic run needs no GitHub workflow
  try {
    const state = execFileSync('gh', ['api', 'repos/' + REPO + '/actions/workflows/' + WORKFLOW, '--jq', '.state'], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000 }).trim();
    if (state !== 'active') remoteProbe = { ok: false, why: 'workflow ' + WORKFLOW + ' is ' + state };
  } catch (e) { remoteProbe = { ok: false, why: String(e.stderr || e.message).split('\n')[0].slice(0, 140) }; }
}
const pre = preflight({ plan: Object.fromEntries(platforms.map((p) => [p, plan[p]])), maestroDir, remote: remoteProbe, needCodemagic: { wanted: force?.lane === 'codemagic', have: !force || force.lane !== 'codemagic' || cmConfigs.some((c) => !force.account || c.index === force.account) } });
if (!pre.ok) {
  log('preflight failed (exit ' + pre.code + '): ' + pre.problems.join('; '));
  process.exit(pre.code);
}
const setSecret = (name, hex) => execFileSync('gh', ['secret', 'set', name, '-R', REPO], { env, input: hex, stdio: ['pipe', 'pipe', 'pipe'] });
const setKey = (hex) => setSecret('APP_QA_KEY', hex);
// The long-lived key of the sealed compile caches (cacheKeyHex): the same value every call, so the cache of the last run opens.
// Without it the workflow builds cold (runner/app-cache.mjs skips), so a failure here is a warning, not an error.
const setCacheKey = () => { try { setSecret('APP_QA_CACHE_KEY', cacheKeyHex()); } catch (e) { log('WARNING: could not set APP_QA_CACHE_KEY, native builds run without the compile cache: ' + String(e.stderr || e.message).slice(0, 150)); } };

// ---- one call at a time (they share APP_QA_KEY); leftovers of a killed caller are removed first. A background iOS
// build holds its release only until Codemagic has fetched it (about a minute; longer while Codemagic queues).
const ageMin = (t) => (Date.now() - Date.parse(t)) / 60000;
// A full run (native build + 8 flows per platform) takes 40-55 minutes, and app-qa is mostly a background (deep lane)
// step: the old 10-minute wait turned every call behind a full run into "another app-qa call is still running"
// (2026-11-27 08:07 and 09:02 in PTH). 25 minutes: the PTH deep step stops the whole call at 75, and a full run behind
// the wait needs up to 50. APP_QA_LOCK_WAIT_MIN overrides (0 = do not wait).
const LOCK_WAIT_MS = Math.max(0, Number(process.env.APP_QA_LOCK_WAIT_MIN ?? 25)) * 60000;
// Orphan candidates (tag -> first time seen): a release whose run is gone is deleted only when two polls 30 s apart agree.
// A call that is cleaning up has deleted its run a moment before it replaces APP_QA_KEY and deletes the release; deleting
// the release in that gap would let the next call's key be overwritten (2026-11-27).
const ORPHAN_CONFIRM_MS = 30000;
const orphanSeen = new Map();
async function sweepAndLock(waitUntil = Math.min(Date.now() + LOCK_WAIT_MS, deadlineAt)) {
  for (let attempt = 0; ; attempt++) {
    const runs = JSON.parse(gh(['run', 'list', '-R', REPO, '-w', WORKFLOW, '-L', '50', '--json', 'databaseId,displayTitle,status,createdAt,updatedAt']));
    for (const r of runs) {
      if (r.status !== 'completed' && ageMin(r.createdAt) > 180) { try { gh(['run', 'cancel', String(r.databaseId), '-R', REPO]); log('cancelled abandoned run ' + r.displayTitle); } catch { /* already ending */ } }
      if (r.status === 'completed' && ageMin(r.updatedAt) > 30) { try { gh(['run', 'delete', String(r.databaseId), '-R', REPO]); log('deleted leftover run ' + r.displayTitle); } catch { /* gone */ } }
    }
    const active = runs.filter((r) => r.status !== 'completed' && ageMin(r.createdAt) <= 180).map((r) => r.displayTitle);
    // A release handed to a background iOS process (title ends in 'ios-background') needs no lock: iOS has its own key
    // copy on Codemagic and the process deletes it; only GitHub runs share APP_QA_KEY.
    const relAge = (x) => (Date.now() - releaseTime(x)) / 60000; // publishedAt: createdAt is the commit's date
    const allRels = JSON.parse(gh(['release', 'list', '-R', REPO, '-L', '100', '--json', 'tagName,createdAt,publishedAt,name']));
    const orphans = new Set(orphanedLocks(allRels, runs, Date.now(), { runsLimit: 50 }));
    for (const t of [...orphanSeen.keys()]) if (!orphans.has(t)) orphanSeen.delete(t);
    const removed = new Set();
    for (const t of orphans) {
      if (!orphanSeen.has(t)) { orphanSeen.set(t, Date.now()); continue; }
      if (Date.now() - orphanSeen.get(t) < ORPHAN_CONFIRM_MS) continue;
      try { gh(['release', 'delete', t, '-R', REPO, '--cleanup-tag', '-y']); log('deleted orphaned lock ' + t + ' (its run is gone)'); orphanSeen.delete(t); removed.add(t); } catch { /* gone */ }
    }
    const rels = allRels.filter((x) => !removed.has(x.tagName) && x.tagName.startsWith('app-qa-') && !(/ios-background$/.test(x.name || '') && relAge(x) <= 180));
    for (const r of rels.filter((x) => relAge(x) > 180)) { try { gh(['release', 'delete', r.tagName, '-R', REPO, '--cleanup-tag', '-y']); log('deleted leftover release ' + r.tagName); } catch { /* gone */ } }
    const held = [...active, ...rels.filter((x) => relAge(x) <= 180).map((x) => x.tagName)];
    if (!held.length) return;
    if (Date.now() >= waitUntil) throw new Error('another app-qa call is still running (' + held.join(', ') + ')');
    if (attempt === 0) log('waiting for the previous app-qa call to free the repo (' + held.join(', ') + ')');
    await sleep(15000);
  }
}

// sweepAndLock only looks: two calls that waited for the same previous call both saw the repo free at one poll and both
// went on (2026-11-27, aq-20261127091937-6f7c and aq-20261127091946-f164, 9 s apart); the later APP_QA_KEY overwrote the
// earlier one and that run could not decrypt its app. The release is the lock: create it, then only the oldest app-qa
// release holds the repo (lockHolder); any other call deletes its own release and waits again. The key is set after this.
async function acquireLock(createRelease) {
  const waitUntil = Math.min(Date.now() + LOCK_WAIT_MS, deadlineAt); // one deadline for every retry
  const holderNow = async () => {
    for (let t = 0; t < 5; t++) {
      const rels = JSON.parse(gh(['release', 'list', '-R', REPO, '-L', '100', '--json', 'tagName,createdAt,publishedAt,name']));
      if (rels.some((x) => x.tagName === tag)) return lockHolder(rels);
      await sleep(2000); // the list can lag the create by a moment
    }
    return null;
  };
  for (;;) {
    await sweepAndLock(waitUntil);
    createRelease();
    // Asked twice, 3 s apart: a release published a moment before ours may not be in the first list yet.
    let holder = await holderNow();
    if (holder === null || holder === tag) { await sleep(3000); holder = await holderNow(); }
    if (holder === null || holder === tag) return; // ours, or the list never showed it: the old behaviour
    log('another app-qa call took the repo at the same moment (' + holder + '), waiting');
    try { gh(['release', 'delete', tag, '-R', REPO, '--cleanup-tag', '-y']); } catch (e) { throw new Error('could not give the app-qa lock back: ' + String(e.stderr || e.message).slice(0, 150)); }
    if (Date.now() >= waitUntil) throw new Error('could not take the app-qa lock (' + holder + ' holds it)');
    await sleep(5000 + Math.floor(Math.random() * 10000));
  }
}

const rid = 'aq-' + new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14) + '-' + randomBytes(2).toString('hex');
const tag = 'app-qa-' + rid;
const outDir = path.resolve(opts.out || path.join(os.tmpdir(), rid));
fs.mkdirSync(outDir, { recursive: true });
try { fs.rmSync(path.join(outDir, 'verdicts.json'), { force: true }); } catch { /* none */ } // a reused --out folder never shows an older run's verdicts
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'app-qa-'));
fs.writeFileSync(path.join(work, 'list.txt'), files.join('\n') + '\n');
execFileSync(tarBin, ['-czf', path.join(work, 'app.tgz'), '-T', path.join(work, 'list.txt')], { cwd: appDir });
const key = randomBytes(32);
fs.writeFileSync(path.join(work, 'app.tgz.enc'), seal(key, fs.readFileSync(path.join(work, 'app.tgz'))));
fs.rmSync(path.join(work, 'app.tgz'));
log(files.length + ' files packed');

// ---- reuse an earlier release build when only JS changed
const fp = opts.full ? null : nativeFingerprint(appDir);
const sk = shellKey(fp, mediaHash(appDir, files));
const reuse = [];
for (const p of platforms) {
  const shell = findShell(appId, p, sk);
  if (!shell) continue;
  fs.writeFileSync(path.join(work, 'shell-' + p + '.tgz.enc'), seal(key, fs.readFileSync(shell)));
  reuse.push(p);
}
log(opts.full ? 'full native build (--full)' : !fp ? 'no Expo fingerprint (node_modules missing?): full native build'
  : reuse.length ? 'JS-only change: reusing the earlier build for ' + reuse.join(', ') + (reuse.length < platforms.length ? '; native build for the rest' : '')
  : 'native code or media changed since the last kept build: full native build');

const keepShell = (platform, tgz) => {
  const kept = sk && !reuse.includes(platform) ? storeShell(appId, platform, sk, tgz) : null;
  if (kept) log(platform + ': build kept for JS-only runs (' + Math.round(fs.statSync(kept).size / 1e6) + ' MB)');
};

let runId = null;
let dispatched = false;
let cmBuildId = null;
// handedOff: the iOS half belongs to the detached background process (it deletes the release). cmDone: the foreground
// Codemagic build finished, so cleanup has nothing to cancel; the release is still this call's to delete. One flag for both
// left the release (the lock) behind after every foreground Codemagic run, and the next call waited 25 min and gave up
// (PTH deep lane 2026-12-01: b540181b, 55e589f7 "exit 75", lock app-qa-aq-20261201033135-5f65 kept for 2 h).
let handedOff = false;
let cmDone = false;
let ghDoneFile = null;
// keySet: this call put its key in APP_QA_KEY. lockGiven: it gave the lock away (release renamed '... ios-background'),
// so another call may own APP_QA_KEY now. cleanup replaces the key only when both say it is still ours.
let keySet = false;
let lockGiven = false;
let renamePending = false;
const giveLock = () => {
  try { gh(['release', 'edit', tag, '-R', REPO, '--title', tag + ' ios-background']); lockGiven = true; } catch { /* the lock then waits for it */ }
};
let cm = null;
// nonGreen: the call did not end green (a red flow, no verdict, an error, an interruption): the logs of the jobs that did not succeed
// are downloaded into outDir/job-logs before the run is deleted, and the run is kept when they could not be (2026-12-08: three iOS runs
// with lost shards were deleted with nothing to read). redShards: the names of the iOS shard jobs that hold a flow without a green verdict.
let nonGreen = false;
let redShards = [];
const findRun = () => JSON.parse(gh(['run', 'list', '-R', REPO, '-w', WORKFLOW, '-L', '20', '--json', 'databaseId,displayTitle'])).find((x) => x.displayTitle === rid)?.databaseId ?? null;
/**
 * Downloads the logs of the jobs that did not succeed (and of the iOS shards that hold a red or verdict-less flow) of the run into
 * outDir/job-logs/<job>.log. A job GitHub never started has no log: its annotation is written instead. Resolves true when every
 * wanted log (or the reason there is none) was written, false when a download failed (the caller then keeps the run).
 */
async function saveJobLogs() {
  const view = JSON.parse(gh(['run', 'view', String(runId), '-R', REPO, '--json', 'jobs']));
  const wanted = evidenceJobs(view.jobs, redShards);
  if (!wanted.length) return true;
  const dir = path.join(outDir, 'job-logs');
  fs.mkdirSync(dir, { recursive: true });
  let ok = true;
  for (const j of wanted) {
    const f = path.join(dir, j.name.replace(/[^A-Za-z0-9._-]+/g, '_') + '.log');
    try {
      let text = '';
      try { text = await ghAsync(['api', '--allow-escape-sequences', 'repos/' + REPO + '/actions/jobs/' + j.databaseId + '/logs']); } catch (e) {
        if (!/404|Not Found|BlobNotFound/i.test(String(e.stderr || e.message))) throw e; // a job that never started has no log
      }
      if (!text.trim()) {
        const notes = JSON.parse(await ghAsync(['api', 'repos/' + REPO + '/check-runs/' + j.databaseId + '/annotations'])).map((a) => a.message);
        text = '(no log: the job ' + (j.conclusion || j.status) + ' without running a step)\n' + notes.join('\n') + '\n';
      }
      fs.writeFileSync(f, text);
    } catch (e) { ok = false; log('could not download the log of ' + j.name + ': ' + String(e.stderr || e.message).split('\n')[0].slice(0, 140)); }
  }
  if (ok) log('job logs of ' + wanted.map((j) => j.name + ' (' + (j.conclusion || j.status) + ')').join(', ') + ' saved in ' + dir);
  return ok;
}
const clock = phaseClock(); // dispatch -> wait -> collect: the wait holds nothing local; only collect (download, unpack) is heavy
let runnerGaveUp = false;
let cleaning = null;
function cleanup() {
  cleaning ??= (async () => {
    if (cmBuildId && !handedOff && !cmDone) { try { await cm.cancel(cmBuildId); log('Codemagic build cancelled'); } catch { /* finished or gone */ } }
    if (!runId && dispatched) { try { runId = findRun(); } catch { /* below */ } }
    if (runId && !opts.keep) {
      try {
        const st = JSON.parse(gh(['run', 'view', String(runId), '-R', REPO, '--json', 'status'])).status;
        if (st !== 'completed') {
          gh(['run', 'cancel', String(runId), '-R', REPO]);
          for (let t = 0; t < 24 && JSON.parse(gh(['run', 'view', String(runId), '-R', REPO, '--json', 'status'])).status !== 'completed'; t++) await sleep(5000);
        }
        // Evidence first: a run that did not end green is deleted only once the logs of its failed / cancelled / red-shard jobs are on disk.
        if (nonGreen && !(await saveJobLogs())) {
          log('run KEPT (job logs could not be downloaded; the sweep of a later call removes it after 30 min): https://github.com/' + REPO + '/actions/runs/' + runId);
        } else {
          gh(['run', 'delete', String(runId), '-R', REPO]);
          log('run deleted');
        }
      } catch { log('could not delete the run; the next app-qa call removes it: https://github.com/' + REPO + '/actions/runs/' + runId); }
    } else if (dispatched && !runId) log('run of ' + rid + ' not found; the next app-qa call removes it');
    // The key is replaced BEFORE the release goes: the release is the lock (sweepAndLock), so a waiting call takes over
    // the moment it is deleted and sets its own key; replacing ours after that overwrote the next call's key and its app
    // could not be decrypted (2026-11-27, aq-20261127091946-f164: "unable to authenticate data").
    // Only our own key is replaced: a call that never set it (killed or timed out while waiting) or that already gave the
    // lock away would overwrite the key of the call running now (review 2026-11-27).
    if (keySet && !lockGiven) { try { setKey(randomBytes(32).toString('hex')); } catch (e) { log('WARNING: could not replace APP_QA_KEY: ' + String(e.stderr || e.message).slice(0, 150)); } }
    // The background iOS process deletes the release once Codemagic has fetched it.
    if (!handedOff) { try { gh(['release', 'delete', tag, '-R', REPO, '--cleanup-tag', '-y']); log('release deleted'); } catch { /* never created, or already gone */ } }
    fs.rmSync(work, { recursive: true, force: true });
    // The background iOS process may delete the release now.
    if (ghDoneFile) { try { fs.writeFileSync(ghDoneFile, ''); } catch { /* it waits, then gives up */ } }
  })();
  return cleaning;
}
for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK', 'SIGHUP']) process.on(sig, () => { log('interrupted, cleaning up'); nonGreen = true; cleanup().finally(() => process.exit(2)); });

// GitHub cancels a hosted job it cannot give a runner after ~15 minutes (not this tool: 2026-12-08, runs 2 and 3). The tool keeps
// waiting for the verdict: it says "queued, no runner" while a job waits and re-runs the jobs GitHub gave up on (gh run rerun
// --failed), at most APP_QA_RERUNS times (default 3) and while the run is younger than APP_QA_QUEUE_BUDGET_MIN (default 100).
const MAX_RERUNS = Math.max(0, Number(process.env.APP_QA_RERUNS ?? 3));
const QUEUE_BUDGET_MIN = Math.max(1, Number(process.env.APP_QA_QUEUE_BUDGET_MIN ?? 100));
async function waitGithub() {
  let last = '';
  let apiErrors = 0;
  let reruns = 0;
  const queuedSince = new Map();
  let queuedLoggedAt = 0;
  const waitStart = Date.now();
  const deadline = Math.min(waitStart + (QUEUE_BUDGET_MIN + 50) * 60000, deadlineAt);
  for (;;) {
    let v;
    try {
      v = JSON.parse(gh(['run', 'view', String(runId), '-R', REPO, '--json', 'status,conclusion,jobs']));
      apiErrors = 0;
    } catch (e) {
      // GitHub answers 5xx now and then: keep waiting rather than throwing the run away. 60 x ~40 s = ~40 min: the 2026-12-04 Actions
      // incident answered 502 on this call for 14 min and the old limit of 20 threw away a 40-minute PTH store-gate run.
      if (++apiErrors > 60) throw e;
      log('GitHub API error while polling (' + String(e.stderr || e.message).split('\n')[0].slice(0, 120) + '), retrying');
      await sleep(30000);
      continue;
    }
    const jobs = v.jobs.filter((j) => j.conclusion !== 'skipped');
    const line = jobs.map((j) => j.name + ':' + (j.conclusion || j.status) + (j.steps?.find((s) => s.status === 'in_progress') ? ' (' + j.steps.find((s) => s.status === 'in_progress').name + ')' : '')).join(' | ');
    if (line !== last) { log(line); last = line; }
    const queued = noteQueued(queuedSince, jobs, Date.now());
    if (queued.length && Date.now() - queuedLoggedAt >= 5 * 60000) {
      queuedLoggedAt = Date.now();
      log('queued, no runner yet: ' + queued.map((q) => q.name + ' ' + q.min + ' min').join(', ') + ' (GitHub gives a hosted job up after ~15 min; the tool then re-runs it, up to ' + MAX_RERUNS + ' times)');
    }
    if (v.status === 'completed') {
      // Jobs GitHub cancelled for want of a runner: re-run them and keep waiting (the finished shards keep their results).
      const idle = neverStartedJobs(v);
      let noRunner = [];
      if (idle.length) {
        const messages = {};
        for (const j of idle) {
          try { messages[j.databaseId] = JSON.parse(gh(['api', 'repos/' + REPO + '/check-runs/' + j.databaseId + '/annotations'])).map((a) => a.message); } catch { /* none */ }
        }
        const lost = unacquiredJobs(v, messages);
        noRunner = lost;
        if (lost.length) {
          const d = rerunDecision({ unacquired: lost.length, reruns, maxReruns: MAX_RERUNS, elapsedMin: (Date.now() - waitStart) / 60000, budgetMin: QUEUE_BUDGET_MIN });
          log('no runner for ' + lost.map((j) => j.name).join(', ') + ' (GitHub: not acquired by a hosted runner); ' + (d.rerun ? d.why : 'giving up: ' + d.why));
          if (!d.rerun) runnerGaveUp = true;
          if (d.rerun) {
            const attempt = Number(JSON.parse(gh(['run', 'view', String(runId), '-R', REPO, '--json', 'attempt'])).attempt || 1);
            let started = false;
            try { gh(['run', 'rerun', String(runId), '-R', REPO, '--failed']); started = true; } catch (e) { log('could not re-run: ' + String(e.stderr || e.message).split('\n')[0].slice(0, 160)); }
            if (started) {
              reruns++;
              // The run reads "completed" until GitHub has started the new attempt.
              for (let t = 0; t < 20; t++) {
                await sleep(3000);
                try { const n = JSON.parse(gh(['run', 'view', String(runId), '-R', REPO, '--json', 'attempt,status'])); if (Number(n.attempt) > attempt || n.status !== 'completed') break; } catch { /* retry */ }
              }
              last = '';
              queuedSince.clear();
              continue;
            }
          }
        }
      }
      const outside = noRunner.length ? null : cancelledFromOutside(v); // a job GitHub gave no runner is not an outside cancel
      // Cancelled from outside, or a job that hit its timeout (GitHub says "cancelled" too): whatever the shards sealed is still
      // downloaded and read; a flow without a junit.xml is "no verdict" (exit 2), never a pass. The shard's own deadline
      // (runner/app-ios-seq.sh) makes the Seal step upload real content before the job timeout.
      if (outside) log(outside + ' (run ' + runId + '); reading the results that exist');
      for (const j of timedOutJobs(v)) log(j.name + ': hit its timeout; reading the results that were sealed');
      // Where the time went, per job and step (the run itself is deleted afterwards).
      const t0 = Date.parse(jobs.map((j) => j.startedAt).filter(Boolean).sort()[0] || 0);
      const mins = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 6000) / 10;
      for (const j of jobs) if (j.startedAt && j.completedAt) log('time ' + j.name + ': starts +' + mins(new Date(t0).toISOString(), j.startedAt) + ' min, takes ' + mins(j.startedAt, j.completedAt) + ' min');
      const steps = jobs.flatMap((j) => (j.steps || []).filter((x) => x.startedAt && x.completedAt && !x.startedAt.startsWith('0001'))
        .map((x) => j.name + ' | ' + x.name + ' | ' + Math.round((Date.parse(x.completedAt) - Date.parse(x.startedAt)) / 1000) + ' s'));
      fs.writeFileSync(path.join(outDir, 'timings.txt'), steps.join('\n') + '\n');
      if (v.conclusion !== 'success') {
        for (const j of jobs.filter((x) => x.conclusion !== 'success')) {
          try { for (const a of JSON.parse(gh(['api', 'repos/' + REPO + '/check-runs/' + j.databaseId + '/annotations']))) if (!/Node\.js 20|capacity constraints/.test(a.message)) log(j.name + ': ' + String(a.message).slice(0, 300)); } catch { /* none */ }
        }
        try { fs.writeFileSync(path.join(outDir, 'failed.log'), gh(['run', 'view', String(runId), '-R', REPO, '--log-failed'])); } catch { /* none */ }
      }
      clock.start('collect');
      // Each artifact by name, six at a time, retried while GitHub throttles the download (a finished run is worth waiting ~17 min for, never deleted unread).
      const names = JSON.parse(gh(['api', 'repos/' + REPO + '/actions/runs/' + runId + '/artifacts?per_page=100', '--jq', '[.artifacts[].name]']));
      await downloadAll(names, (name) => ghAsync(['run', 'download', String(runId), '-R', REPO, '-n', name, '-D', path.join(outDir, name)]), {
        concurrency: 6, log, cleanup: (name) => fs.rmSync(path.join(outDir, name), { recursive: true, force: true }),
      });
      return v;
    }
    if (Date.now() > deadline) throw new Error('timed out after ' + Math.round((Date.now() - started) / 60000) + ' min' + (deadline === deadlineAt ? ' (--max-min)' : ''));
    await sleep(10000);
  }
}

let code = 0;
const allVerdicts = []; // every shard verdict of every platform is kept (verdicts.json), a red one never hides another
let flowRed = 0;
let flowNone = 0;
let iosGroupsDone = [];
try {
  await acquireLock(() => gh(['release', 'create', tag, path.join(work, 'app.tgz.enc'), ...reuse.map((p) => path.join(work, 'shell-' + p + '.tgz.enc')), '-R', REPO, '--title', tag, '--notes', 'Temporary encrypted input of an app-qa run; deleted when the run ends.', '--prerelease']));
  // This call holds the lock now: nothing an earlier call left in outDir may be read as this run's result.
  const stale = clearStaleResults(outDir);
  if (stale.length) log('removed ' + stale.length + ' result entries of an earlier run from ' + outDir);
  if (platforms.includes('ios')) {
    const lane = await chooseIosLane({ configs: cmConfigs, force, log, rid });
    log('ios lane: ' + (lane.conf ? 'Codemagic ' + lane.conf.label : 'GitHub macOS') + ' - ' + lane.why);
    useLane(lane.conf);
    // No GitHub run will exist for this call: its release must not read as an orphan while Codemagic builds.
    if (!ghPlatforms.length) { try { gh(['release', 'edit', tag, '-R', REPO, '--title', tag + NO_RUN_SUFFIX]); } catch (e) { log('could not mark the release as run-less: ' + String(e.stderr || e.message).slice(0, 120)); } }
    if (lane.conf) cm = codemagic(lane.conf, log);
  }
  setKey(key.toString('hex'));
  keySet = true;
  if (ghPlatforms.length) setCacheKey();
  if (cm) {
    cmBuildId = await cm.start({ IOS_DEVICE: opts.iosDevice, ASSET_TAG: tag, APP_ID: appId, APP_QA_KEY: key.toString('hex'), REUSE: reuse.includes('ios') ? 'ios' : '', SHARDS: JSON.stringify(plan.ios), WIDGETS: wplan ? JSON.stringify(wplan) : '' });
    log('ios on Codemagic M2' + (iosBackground ? ' (background)' : '') + ': https://codemagic.io/app/' + cmConf.appId + '/build/' + cmBuildId);
    if (iosBackground) {
      // The detached process owns the iOS half from here: results, kept build, release deletion, the iOS snapshot.
      const stateFile = path.join(kitDir(), 'bg-' + rid + '.json');
      fs.mkdirSync(kitDir(), { recursive: true });
      ghDoneFile = path.join(kitDir(), 'gh-done-' + rid);
      if (!ghPlatforms.length) fs.writeFileSync(ghDoneFile, '');
      fs.writeFileSync(stateFile, JSON.stringify({ buildId: cmBuildId, keyHex: key.toString('hex'), tag, repo: REPO, account: ACCOUNT, outDir: path.join(kitDir(), 'ios-results', rid),
        cmAccount: cmConf.index, cmAppId: cmConf.appId, appId, rid, baseHash: baseHash.ios, shellKey: sk, reused: reuse.includes('ios'), shards: plan.ios, snapshot: savesSnapshot ? current : null, ghDoneFile }), { mode: 0o600 });
      const child = spawn(process.execPath, [path.join(import.meta.dirname, 'app-qa-ios-bg.mjs'), stateFile], { detached: true, stdio: 'ignore', windowsHide: true });
      await new Promise((ok, fail) => { child.once('spawn', ok); child.once('error', fail); });
      child.unref();
      handedOff = true;
      if (savesSnapshot) writePendingIos(appId, current, rid);
      // The lock goes to the next call only once this call's GitHub half (Android, which uses APP_QA_KEY) is done.
      if (ghPlatforms.length) renamePending = true;
      else giveLock();
      log('iOS continues in the background; its result: ' + path.join(kitDir(), 'ios-results', rid) + ' (printed by the next app-qa call)');
    }
  }
  if (ghPlatforms.length) {
    dispatched = true;
    // iOS shards: a few jobs that each run several flows. A placeholder keeps the (skipped) matrix non-empty when iOS is not part of the run.
    const iosPacked = ghPlatforms.includes('ios') ? packShards(plan.ios, opts.iosShards, readFlowTimes(appId, 'ios')) : [];
    // Each flow's Maestro limit is 2.5 x the time it passed in before (floor 480 s, cap 1200 s): runner/app-ios-seq.sh reads "timeout".
    const iosTimed = withFlowTimeouts(iosPacked, readFlowTimes(appId, 'ios'));
    const iosGroups = iosPacked.length ? iosGroupsInput(iosTimed, opts.iosDevice) : [{ id: '0', shards: '[]' }];
    if (iosPacked.length) log('ios shards (' + iosPacked.length + ' macOS jobs): ' + describeGroups(iosPacked));
    const longer = iosTimed.flat().filter((s) => s.timeout);
    if (longer.length) log('ios flow limits above 480 s: ' + longer.map((s) => s.flow + ' ' + s.timeout + ' s').join(', '));
    // MOBILE_QA_REF: run the workflow (and its runner scripts) of another branch, to try a change of this tool before it reaches main.
    clock.start('dispatch');
    await retryInfraOnce(async () => gh(['workflow', 'run', WORKFLOW, '-R', REPO, ...(process.env.MOBILE_QA_REF ? ['--ref', process.env.MOBILE_QA_REF] : []), '-f', 'request_id=' + rid, '-f', 'asset_tag=' + tag, '-f', 'platforms=' + ghPlatforms.join(','), '-f', 'app_id=' + appId,
      '-f', 'ios_runner=' + opts.iosRunner, '-f', 'shards=' + JSON.stringify(ghShards), '-f', 'ios_groups=' + JSON.stringify(iosGroups), '-f', 'reuse=' + reuse.filter((p) => ghPlatforms.includes(p)).join(','), ...(wplan ? ['-f', 'widgets=' + JSON.stringify(wplan)] : []), ...(opts.perf ? ['-f', 'perf=1'] : [])]), { log, label: 'dispatch', canRetry: () => { try { runId = findRun(); } catch { /* unknown: retry */ } return !runId; } }); // a response lost after GitHub took the dispatch must not start a second run
    for (let t = 0; !runId && t < 24; t++) { await sleep(3000); runId = findRun(); }
    if (!runId) throw new Error('run not found');
    log('run ' + rid + ': https://github.com/' + REPO + '/actions/runs/' + runId);
    iosGroupsDone = iosPacked;
    clock.start('wait');
    await waitGithub();
    if (renamePending) giveLock();
    log('phases (ms): ' + JSON.stringify(clock.summary()));
  }
  if (cm && !iosBackground) {
    const build = await cm.wait(cmBuildId);
    cmDone = true; // finished: nothing to cancel (the release stays ours to delete)
    await cm.download(build, work, outDir);
  }
  // Artifacts are sealed with this run's key: open them here.
  openArtifacts({ outDir, key, work, log, onApp: keepShell });
  for (const p of platforms.filter((x) => !(x === 'ios' && iosBackground))) {
    const res = summarizeFlows({ outDir, platform: p, shards: plan[p], log });
    allVerdicts.push(...res.flows);
    const ok = res.ok;
    for (const f of res.flows) log('verdict ' + f.name + ': ' + f.verdict);
    flowRed += res.red; flowNone += res.noVerdict;
    if (p === 'ios' && !cm) redShards = badShardIds(iosGroupsDone, res.flows).map((id) => 'ios shard ' + id);
    // The durations balance the next iOS split (only a GitHub run has them: one job per shard, junit.xml per flow).
    if (p === 'ios' && !cm) recordFlowTimes({ appId, platform: 'ios', outDir, shards: plan.ios });
    // A passing --flows / --widgets run (no snapshot) still exits 0.
    if (ok && savesSnapshot && !moveLastPass(appId, p, current, baseHash[p])) log(p + ': last pass not moved (another run changed it meanwhile); the next --changed run covers the difference');
  }
  // 1 when any flow is red, 2 when any has no verdict (no junit.xml: the shard never sealed, timed out, or did not run), else 0.
  // The store gate: a full run (no --flows / --changed / widgets-only) needs EVERY Maestro flow green; a flow that is absent from the
  // verdicts is a hole in the gate (exit 2), never a pass.
  // The gate is strict (a hole = exit 2) for a run that claims to be one: all flows, the default dark pass, iOS in this call. A run that
  // opts out (--dark X|none, or iOS left to the background: README, `--ios wait` is the gate) is not a gate: its verdicts decide the exit,
  // and verdicts.json says gateComplete:false so nothing mistakes it for a store pass.
  const fullRun = !opts.flows && !opts.changed && !wplan;
  const optedOut = !!opts.dark || iosBackground;
  const gateFacts = { flowNames, darkFlows: darkDefault, platforms: platforms.filter((x) => !(x === 'ios' && iosBackground)), verdicts: allVerdicts };
  const gateHoles = fullRun ? storeGateMissing(gateFacts).concat(iosBackground && platforms.includes('ios') ? ['ios: background run, result not in this call'] : []) : [];
  const gateMissing = optedOut ? [] : gateHoles;
  if (gateHoles.length) log('store gate: ' + (optedOut ? 'NOT a gate run (--dark / background iOS), not green: ' : 'not green: ') + gateHoles.join(', '));
  try { fs.writeFileSync(path.join(outDir, 'verdicts.json'), JSON.stringify({ verdicts: allVerdicts, gateComplete: fullRun && !gateHoles.length, gateMissing: gateHoles, phasesMs: clock.summary() }, null, 1)); } catch { /* folder gone */ }
  // 1 when any flow is red, 2 when any has no verdict or the full gate has a hole, 75 when GitHub gave no runner and nothing ran, else 0.
  code = finalExitCode({ red: flowRed, noVerdict: flowNone, gateMissing: gateMissing.length, unavailable: runnerGaveUp, ran: allVerdicts.some((v) => v.verdict !== 'no verdict') });
  nonGreen = code !== 0;
  log('verdicts: ' + flowRed + ' red, ' + flowNone + ' no verdict -> exit ' + code);
  log('results: ' + outDir + ' (' + Math.round((Date.now() - started) / 6000) / 10 + ' min)');
} catch (e) {
  log('error: ' + e.message);
  code = exitCodeOfError(e);
  nonGreen = true;
  try { fs.writeFileSync(path.join(outDir, 'verdicts.json'), JSON.stringify({ verdicts: allVerdicts, gateComplete: false, error: String(e.message).slice(0, 300), exit: code, phasesMs: clock.summary() }, null, 1)); } catch { /* folder gone */ }
} finally {
  await cleanup();
}
if (previousIosFailed && code === 0) { log('exit 1: the background iOS run of the previous call failed (above)'); code = 1; }
process.exit(code);
