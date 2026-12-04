import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseAmStart, parseMarks, parseResolveActivity, median, medianOf, startupTable, startupLine, launchOnce, measure } from '../runner/perf-start.mjs';
import { summarize } from '../bin/app-qa-lib.mjs';

const AM_OK = `Starting: Intent { cmp=vn.thanhnienpth.app/.MainActivity }
Status: ok
LaunchState: COLD
Activity: vn.thanhnienpth.app/.MainActivity
TotalTime: 1834
WaitTime: 1861
Complete
`;

const LOGCAT = `12-04 08:00:01.100  1111  1111 I ActivityManager: Start proc vn.thanhnienpth.app
12-04 08:00:02.010  4242  4300 I ReactNativeJS: Running "main" with {"rootTag":1}
12-04 08:00:02.300  4242  4300 I ReactNativeJS: 'PTH_PERF mark=splash-hidden ms=412'
12-04 08:00:02.900  4242  4300 I ReactNativeJS: PTH_PERF mark=first-screen ms=905
12-04 08:00:03.000  4242  4300 I ReactNativeJS: PTH_PERF mark=first-screen ms=999
12-04 08:00:03.100  4242  4300 W ReactNativeJS: PTH_PERF mark=Bad_Name ms=5
12-04 08:00:03.200  4242  4242 I Other: PTH_PERF mark=not-js ms=7
12-04 08:00:03.300  4242  4300 I ReactNativeJS: X_PERF mark=data-ready ms=1500
12-04 08:00:03.400  4242  4300 I ReactNativeJS: PERF mark=x ms=abc
`;

test('parseAmStart: a cold start reads TotalTime, WaitTime and LaunchState', () => {
  const r = parseAmStart(AM_OK);
  assert.deepEqual([r.ok, r.status, r.launchState, r.totalTime, r.waitTime], [true, 'ok', 'COLD', 1834, 1861]);
  assert.equal(r.activity, 'vn.thanhnienpth.app/.MainActivity');
});

test('parseAmStart: CRLF output, a warm start, and a missing TotalTime is not ok', () => {
  assert.equal(parseAmStart(AM_OK.replace(/\n/g, '\r\n')).totalTime, 1834);
  assert.equal(parseAmStart(AM_OK.replace('COLD', 'WARM')).launchState, 'WARM');
  const none = parseAmStart('Starting: Intent { cmp=a/.B }\nStatus: ok\nLaunchState: COLD\nComplete\n');
  assert.equal(none.ok, false);
  assert.equal(none.totalTime, null);
  const err = parseAmStart('Starting: Intent { cmp=a/.B }\nError type 3\nError: Activity class {a/a.B} does not exist.\n');
  assert.equal(err.ok, false);
  assert.equal(parseAmStart('Status: timeout\nTotalTime: 12000\nWaitTime: 12001\n').ok, false);
  assert.equal(parseAmStart('').ok, false);
  assert.equal(parseAmStart(null).totalTime, null);
});

test('parseMarks: only ReactNativeJS lines of the form <X>PERF mark=<name> ms=<int>; the first line per name wins', () => {
  assert.deepEqual(parseMarks(LOGCAT), { 'splash-hidden': 412, 'first-screen': 905, 'data-ready': 1500 });
  assert.deepEqual(parseMarks(''), {});
  assert.deepEqual(parseMarks(null), {});
});

test('parseResolveActivity: the component line after the priority line; "No activity found" is null', () => {
  assert.equal(parseResolveActivity('priority=0 preferredOrder=0 match=0x108000 specificIndex=-1 isDefault=true\nvn.thanhnienpth.app/.MainActivity\n'), 'vn.thanhnienpth.app/.MainActivity');
  assert.equal(parseResolveActivity('vn.x.app/vn.x.app.MainActivity\r\n'), 'vn.x.app/vn.x.app.MainActivity');
  assert.equal(parseResolveActivity('No activity found'), null);
  assert.equal(parseResolveActivity(''), null);
});

test('median and medianOf: odd, even, missing values and failed runs', () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([1, 2, 3, 10]), 3);
  assert.equal(median([]), null);
  const m = medianOf([
    { ok: true, totalTime: 100, waitTime: 110, marks: { a: 10, b: 50 } },
    { ok: true, totalTime: 300, waitTime: 310, marks: { a: 30 } },
    { ok: false, totalTime: null, waitTime: null, marks: {} },
    { ok: true, totalTime: 200, waitTime: 210, marks: { a: 20, b: 70 } },
  ]);
  assert.deepEqual(m, { totalTime: 200, waitTime: 210, marks: { a: 20, b: 60 }, runs: 3 });
  assert.equal(medianOf([]).totalTime, null);
});

test('startupTable and startupLine print first, runs and median', () => {
  const s = { activity: 'a/.M', first: { totalTime: 2500, waitTime: 2510, marks: { 'splash-hidden': 600 } }, runs: [{ totalTime: 1800, waitTime: 1810, marks: { 'splash-hidden': 400 } }], median: { totalTime: 1800, waitTime: 1810, marks: { 'splash-hidden': 400 }, runs: 1 } };
  const t = startupTable(s);
  assert.match(t, /## Cold start/);
  assert.match(t, /\| first \(after install\) \| 2500 \| 2510 \| 600 \|/);
  assert.match(t, /\| median \| 1800 \| 1810 \| 400 \|/);
  assert.equal(startupTable(null), '');
  assert.match(startupLine(s), /median TotalTime 1800 ms, WaitTime 1810 ms over 1 runs, marks splash-hidden=400, first launch 2500 ms/);
  assert.match(startupLine({ error: 'no launcher activity', median: { totalTime: null } }), /no numbers \(no launcher activity\)/);
});

// A fake adb: the app logs its marks on every start.
function fakeAdb({ amOut = AM_OK, resolve = 'priority=0\nvn.test.app/.MainActivity\n', logcatAfter = 0 } = {}) {
  const calls = [];
  let started = 0, polls = 0;
  const fn = (...a) => {
    calls.push(a.join(' '));
    if (a.includes('resolve-activity')) return resolve;
    if (a.includes('start')) { started++; polls = 0; return amOut; }
    if (a[0] === 'logcat' && a.includes('-d')) { polls++; return polls > logcatAfter ? LOGCAT : ''; }
    return '';
  };
  return { fn, calls, started: () => started };
}
const noSleep = async () => {};
let clock = 0;
const tick = () => (clock += 100);

test('launchOnce: stops the app, clears logcat, starts with -W and returns the marks once the last mark is in', async () => {
  const f = fakeAdb({ logcatAfter: 1 });
  const r = await launchOnce({ activity: 'vn.test.app/.MainActivity', lastMark: 'data-ready', adbFn: f.fn, sleepFn: noSleep, now: tick });
  assert.deepEqual(f.calls.slice(0, 3), ['shell am force-stop vn.test.app', 'logcat -c', 'shell am start -W -n vn.test.app/.MainActivity']);
  assert.equal(r.ok, true);
  assert.equal(r.totalTime, 1834);
  assert.deepEqual(r.marks, { 'splash-hidden': 412, 'first-screen': 905, 'data-ready': 1500 });
});

test('launchOnce: without a last mark it waits for a quiet period, and ends at the timeout when the app logs nothing', async () => {
  const f = fakeAdb();
  const r = await launchOnce({ activity: 'a.b/.M', adbFn: f.fn, sleepFn: noSleep, now: tick, quietMs: 300 });
  assert.equal(Object.keys(r.marks).length, 3);
  const silent = fakeAdb({ logcatAfter: 1e9 });
  clock = 0;
  const s = await launchOnce({ activity: 'a.b/.M', adbFn: silent.fn, sleepFn: noSleep, now: tick, timeoutMs: 2000 });
  assert.deepEqual(s.marks, {});
  assert.equal(s.ok, true);
  assert.ok(silent.calls.filter((c) => c.startsWith('logcat -d')).length <= 25);
});

test('launchOnce: a failed am start is reported, never thrown', async () => {
  const f = fakeAdb({ amOut: 'Error type 3\nError: Activity class does not exist.\n' });
  const r = await launchOnce({ activity: 'a.b/.M', lastMark: 'data-ready', adbFn: f.fn, sleepFn: noSleep, now: tick, timeoutMs: 500 });
  assert.equal(r.ok, false);
  assert.match(r.error, /am start/);
});

test('measure: first launch on its own, N runs, a median, and the app is left stopped', async () => {
  const f = fakeAdb();
  clock = 0;
  const r = await measure({ pkg: 'vn.test.app', starts: 3, lastMark: 'data-ready', adbFn: f.fn, sleepFn: noSleep, now: tick });
  assert.equal(r.activity, 'vn.test.app/.MainActivity');
  assert.equal(r.runs.length, 3);
  assert.equal(f.started(), 4);
  assert.equal(r.first.totalTime, 1834);
  assert.equal(r.median.totalTime, 1834);
  assert.equal(r.median.marks['splash-hidden'], 412);
  assert.equal(f.calls.at(-1), 'shell am force-stop vn.test.app');
});

test('measure: an app without a launcher activity gives an error and no runs', async () => {
  const r = await measure({ pkg: 'vn.test.app', adbFn: () => 'No activity found', sleepFn: noSleep });
  assert.equal(r.activity, null);
  assert.match(r.error, /no launcher activity/);
  assert.equal(r.runs.length, 0);
});

test('summarize prints the cold-start median of a shard that has startup.json', () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'startup-'));
  const dir = path.join(out, 'android-light-s');
  fs.mkdirSync(path.join(dir, 'perf'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'junit.xml'), '<testsuites><testsuite><testcase name="s"/></testsuite></testsuites>');
  fs.writeFileSync(path.join(dir, 'perf', 'startup.json'), JSON.stringify({ activity: 'a/.M', first: { totalTime: 2500 }, runs: [], median: { totalTime: 1800, waitTime: 1810, marks: { 'splash-hidden': 400 }, runs: 5 } }));
  const lines = [];
  const ok = summarize({ outDir: out, platform: 'android', shards: [{ flow: 's', pass: 'light' }], log: (x) => lines.push(x) });
  fs.rmSync(out, { recursive: true, force: true });
  assert.equal(ok, true);
  assert.ok(lines.some((l) => /android\/light s perf cold start: median TotalTime 1800 ms/.test(l)), lines.join('\n'));
});

test('perf-gfx report keeps the frame table and appends the Cold start table', async () => {
  const { execFileSync } = await import('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rep-'));
  fs.writeFileSync(path.join(dir, 'perf.json'), JSON.stringify([{ label: 'flow', ok: true, totalFrames: 10, jankyFrames: 1, jankyPercent: 10, p50: 5, p90: 6, p95: 7, p99: 8, slowUiThread: 0, slowIssueDrawCommands: 0, missedVsync: 0 }]));
  fs.writeFileSync(path.join(dir, 'startup.json'), JSON.stringify({ activity: 'a/.M', first: { totalTime: 2500, waitTime: 2500, marks: {} }, runs: [], median: { totalTime: 1800, waitTime: 1810, marks: {}, runs: 5 } }));
  const stdout = execFileSync(process.execPath, [path.join(import.meta.dirname, '../runner/perf-gfx.mjs'), 'report'], { env: { ...process.env, PERF_OUT: dir }, encoding: 'utf8' });
  const md = fs.readFileSync(path.join(dir, 'perf.md'), 'utf8');
  fs.rmSync(dir, { recursive: true, force: true });
  assert.match(md, /^\| screen \| frames/);
  assert.match(md, /## Cold start/);
  assert.match(stdout, /perf cold start: median TotalTime 1800 ms/);
});

test('app-android.sh runs perf-start inside the PERF block, before the flow', () => {
  const sh = fs.readFileSync(path.join(import.meta.dirname, '../runner/app-android.sh'), 'utf8');
  assert.ok(sh.indexOf('runner/perf-start.mjs') > sh.indexOf('export PERF_OUT='));
  assert.ok(sh.indexOf('runner/perf-start.mjs') < sh.indexOf('maestro test'));
});
