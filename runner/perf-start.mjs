#!/usr/bin/env node
// Cold-start measurement for the Android shard (app-qa --perf, env PERF=1), run after the APK is installed and before the
// Maestro flow: the first launch after install (recorded on its own), then N cold starts.
//   each start: am force-stop, logcat -c, am start -W -n <launcher activity>, then wait until the app has logged its last mark
//   (PERF_LAST_MARK, else until no new mark for 2.5 s after the first one) or 12 s.
//   from am start -W: TotalTime and WaitTime (ms); from logcat (tag ReactNativeJS) every line "<ANYTHING>PERF mark=<name> ms=<int>".
// Writes <PERF_OUT>/startup.json { activity, first, runs, median }. Always ends with force-stop so the flow starts from a stopped app.
// Env: PERF_OUT, APP_ID (or PERF_PKG), PERF_STARTS (default 5), PERF_LAST_MARK, PERF_START_TIMEOUT_MS (default 12000), ADB / ADB_CMD as perf-gfx.mjs.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const int = (s) => (s == null ? null : Number(s));

/** The component ("pkg/.Activity") that "cmd package resolve-activity --brief" printed, or null when none was found. */
export function parseResolveActivity(text) {
  const lines = String(text || '').split(/\r?\n/).map((l) => l.trim());
  for (let i = lines.length - 1; i >= 0; i--) if (/^[A-Za-z0-9_.]+\/[A-Za-z0-9_.$]+$/.test(lines[i])) return lines[i];
  return null;
}

/** What "am start -W" printed: Status, LaunchState, Activity, TotalTime, WaitTime (ms). ok = Status ok and a TotalTime. */
export function parseAmStart(text) {
  const t = String(text || '');
  const pick = (name) => new RegExp('^\\s*' + name + ':\\s*(\\S.*?)\\s*$', 'm').exec(t)?.[1] ?? null;
  const total = pick('TotalTime');
  const wait = pick('WaitTime');
  const status = pick('Status');
  const out = {
    status,
    launchState: pick('LaunchState'),
    activity: pick('Activity'),
    totalTime: total != null && /^\d+$/.test(total) ? int(total) : null,
    waitTime: wait != null && /^\d+$/.test(wait) ? int(wait) : null,
  };
  out.ok = (status == null || status === 'ok') && out.totalTime != null && !/^Error/m.test(t);
  return out;
}

/** {name: ms} of the "<ANYTHING>PERF mark=<name> ms=<int>" lines the JS side logged (tag ReactNativeJS). The first line per name wins. */
export function parseMarks(text) {
  const marks = {};
  for (const line of String(text || '').split(/\r?\n/)) {
    if (!line.includes('ReactNativeJS')) continue;
    const m = /PERF mark=([a-z0-9-]+) ms=(\d+)(?!\d)/.exec(line);
    if (m && !(m[1] in marks)) marks[m[1]] = Number(m[2]);
  }
  return marks;
}

/** Median of integers (even count: mean of the middle two, rounded); null for an empty list. */
export function median(values) {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const h = v.length >> 1;
  return v.length % 2 ? v[h] : Math.round((v[h - 1] + v[h]) / 2);
}

/** The median of the runs that measured: totalTime, waitTime and every mark seen in at least one run. */
export function medianOf(runs) {
  const good = runs.filter((r) => r && r.ok !== false);
  const names = [...new Set(good.flatMap((r) => Object.keys(r.marks || {})))].sort();
  const marks = {};
  for (const n of names) marks[n] = median(good.map((r) => r.marks?.[n]).filter((x) => x != null));
  return { totalTime: median(good.map((r) => r.totalTime)), waitTime: median(good.map((r) => r.waitTime)), marks, runs: good.length };
}

/** The "Cold start" table of perf.md: first launch, every run, the median. */
export function startupTable(s) {
  if (!s) return '';
  const f = (v) => (v == null ? '-' : String(v));
  const names = [...new Set([s.first, ...(s.runs || []), s.median].flatMap((r) => Object.keys(r?.marks || {})))].sort();
  const row = (label, r) => '| ' + [label, f(r?.totalTime), f(r?.waitTime), ...names.map((n) => f(r?.marks?.[n]))].join(' | ') + ' |';
  const head = '| cold start | TotalTime ms | WaitTime ms |' + names.map((n) => ' ' + n + ' ms |').join('') + '\n|---|---|---|' + names.map(() => '---|').join('');
  const body = [row('first (after install)', s.first), ...(s.runs || []).map((r, i) => row('run ' + (i + 1), r)), row('median', s.median)];
  return '\n## Cold start\n\n' + [head, ...body].join('\n') + '\n';
}

/** One log line for the summary the client prints. */
export function startupLine(s) {
  if (!s || !s.median || s.median.totalTime == null) return 'perf cold start: no numbers' + (s?.error ? ' (' + s.error + ')' : '');
  const marks = Object.entries(s.median.marks || {}).map(([k, v]) => k + '=' + v).join(' ');
  return 'perf cold start: median TotalTime ' + s.median.totalTime + ' ms, WaitTime ' + s.median.waitTime + ' ms over ' + s.median.runs + ' runs' + (marks ? ', marks ' + marks : '')
    + (s.first?.totalTime != null ? ', first launch ' + s.first.totalTime + ' ms' : '');
}

const adbCmd = () => (process.env.ADB_CMD ? JSON.parse(process.env.ADB_CMD) : [process.env.ADB || 'adb']);
const adb = (...args) => { const [bin, ...pre] = adbCmd(); return execFileSync(bin, [...pre, ...args], { encoding: 'utf8', timeout: 60000, maxBuffer: 16 << 20 }); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** One launch: stop, clear logcat, am start -W, wait for the marks. adbFn and now are injectable for tests. */
export async function launchOnce({ activity, lastMark, timeoutMs = 12000, quietMs = 2500, pollMs = 500, adbFn = adb, sleepFn = sleep, now = Date.now }) {
  adbFn('shell', 'am', 'force-stop', activity.split('/')[0]);
  try { adbFn('logcat', '-c'); } catch { /* an empty buffer is fine */ }
  const t0 = now();
  let am;
  try { am = parseAmStart(adbFn('shell', 'am', 'start', '-W', '-n', activity)); } catch (e) { return { ok: false, error: 'am start failed: ' + String(e.message).split('\n')[0].slice(0, 160), marks: {} }; }
  let marks = {};
  let lastChange = now();
  while (now() - t0 < timeoutMs) {
    let log = '';
    try { log = adbFn('logcat', '-d', '-s', 'ReactNativeJS:V'); } catch { /* retry */ }
    const next = parseMarks(log);
    if (Object.keys(next).length !== Object.keys(marks).length) lastChange = now();
    marks = next;
    if (lastMark ? lastMark in marks : Object.keys(marks).length > 0 && now() - lastChange >= quietMs) break;
    await sleepFn(pollMs);
  }
  return { ok: am.ok, launchState: am.launchState, totalTime: am.totalTime, waitTime: am.waitTime, marks, ...(am.ok ? {} : { error: 'am start: ' + (am.status || 'no TotalTime') }) };
}

export async function measure({ pkg, starts = 5, lastMark, timeoutMs = 12000, adbFn = adb, sleepFn = sleep, now = Date.now }) {
  const resolved = parseResolveActivity(adbFn('shell', 'cmd', 'package', 'resolve-activity', '--brief', pkg));
  if (!resolved) return { activity: null, error: 'no launcher activity for ' + pkg, first: null, runs: [], median: medianOf([]) };
  const opts = { activity: resolved, lastMark, timeoutMs, adbFn, sleepFn, now };
  const first = await launchOnce(opts);
  const runs = [];
  for (let i = 0; i < starts; i++) runs.push(await launchOnce(opts));
  try { adbFn('shell', 'am', 'force-stop', pkg); } catch { /* the flow clears the app anyway */ }
  return { activity: resolved, first, runs, median: medianOf(runs) };
}

async function main() {
  const outDir = process.env.PERF_OUT;
  const pkg = process.env.APP_ID || process.env.PERF_PKG;
  if (!outDir) throw new Error('PERF_OUT is required');
  if (!/^[A-Za-z0-9._]+$/.test(pkg || '')) throw new Error('APP_ID is required');
  const lastMark = /^[a-z0-9-]+$/.test(process.env.PERF_LAST_MARK || '') ? process.env.PERF_LAST_MARK : undefined;
  const starts = Math.min(20, Math.max(1, Number(process.env.PERF_STARTS) || 5));
  const timeoutMs = Number(process.env.PERF_START_TIMEOUT_MS) || 12000;
  fs.mkdirSync(outDir, { recursive: true });
  const result = await measure({ pkg, starts, lastMark, timeoutMs });
  fs.writeFileSync(path.join(outDir, 'startup.json'), JSON.stringify(result, null, 2));
  console.log(startupLine(result));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => { console.error('perf-start: ' + String(e.message).split('\n')[0].slice(0, 200)); process.exitCode = 1; });
}
