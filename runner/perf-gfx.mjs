#!/usr/bin/env node
// Opt-in frame-time capture for the Android shard (app-qa --perf, env PERF=1): `dumpsys gfxinfo <package>` read and parsed.
//   serve   a tiny HTTP server on 127.0.0.1 that a Maestro flow calls (the flow cannot run adb itself):
//             evalScript: ${http.get('http://127.0.0.1:18765/reset?label=hom-nay')}   ... the gestures ...
//             evalScript: ${http.get('http://127.0.0.1:18765/dump?label=hom-nay')}
//           /reset zeroes the app's frame stats, /dump saves the raw gfxinfo (<label>.txt) and appends the parsed numbers.
//   reset | dump <label>   the same two actions from the shell (the whole flow: reset before it, dump after it)
//   report  writes perf.md (frame table, then the "Cold start" table when startup.json exists) from perf.json
//           /animation?scale=0|1 sets the transition animation scale (0 = reduce motion, the app's loops stop after a relaunch).
// Env: PERF_OUT (folder for the files), PERF_PKG (the app's package), PERF_PORT (default 18765), ADB (default adb).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { startupLine, startupTable } from './perf-start.mjs';

const num = (s) => (s == null ? null : Number(s));
const first = (text, re) => re.exec(text)?.[1] ?? null;

/** Numbers of one `dumpsys gfxinfo` text: total frames, janky frames and %, percentiles (ms), the "Number ..." counters. */
export function parseGfxinfo(text) {
  const t = String(text || '');
  const janky = /Janky frames: (\d+) \(([\d.]+)%\)/.exec(t);
  const counter = (name) => num(first(t, new RegExp('Number ' + name + ': (\\d+)')));
  const pct = (kind, p) => num(first(t, new RegExp('^' + p + 'th ' + kind + 'percentile: (\\d+)ms', 'm')));
  const out = {
    totalFrames: num(first(t, /Total frames rendered: (\d+)/)),
    jankyFrames: janky ? Number(janky[1]) : null,
    jankyPercent: janky ? Number(janky[2]) : null,
    jankyLegacy: num(first(t, /Janky frames \(legacy\): (\d+)/)),
    p50: pct('', 50), p90: pct('', 90), p95: pct('', 95), p99: pct('', 99),
    gpuP50: pct('gpu ', 50), gpuP90: pct('gpu ', 90), gpuP95: pct('gpu ', 95), gpuP99: pct('gpu ', 99),
    missedVsync: counter('Missed Vsync'), highInputLatency: counter('High input latency'), slowUiThread: counter('Slow UI thread'),
    slowBitmapUploads: counter('Slow bitmap uploads'), slowIssueDrawCommands: counter('Slow issue draw commands'), frameDeadlineMissed: counter('Frame deadline missed'),
  };
  out.ok = out.totalFrames != null && out.p50 != null;
  return out;
}

/** The table of perf.md: one row per captured label. */
export function perfTable(rows) {
  const f = (v) => (v == null ? '-' : String(v));
  const head = '| screen | frames | janky | janky % | p50 ms | p90 ms | p95 ms | p99 ms | slow UI | slow draw | missed vsync |\n|---|---|---|---|---|---|---|---|---|---|---|';
  const body = rows.map((r) => '| ' + [r.label, f(r.totalFrames), f(r.jankyFrames), f(r.jankyPercent), f(r.p50), f(r.p90), f(r.p95), f(r.p99), f(r.slowUiThread), f(r.slowIssueDrawCommands), f(r.missedVsync)].join(' | ') + ' |');
  return [head, ...body].join('\n') + '\n';
}

/** One log line per label, for the summary the client prints. */
export function perfLines(rows) {
  return rows.map((r) => 'perf ' + r.label + ': ' + (r.ok ? r.totalFrames + ' frames, janky ' + r.jankyFrames + ' (' + r.jankyPercent + '%), p50/p90/p95/p99 ' + [r.p50, r.p90, r.p95, r.p99].join('/') + ' ms, slow UI ' + r.slowUiThread + ', slow draw ' + r.slowIssueDrawCommands
    : 'no frame numbers (' + (r.error || 'gfxinfo had no stats') + ')'));
}

const SAFE_LABEL = /^[A-Za-z0-9._-]{1,60}$/;
// ADB_CMD (a JSON array, e.g. ["node","fake-adb.mjs"]) replaces the adb command line: for tests off the emulator.
const adbCmd = () => (process.env.ADB_CMD ? JSON.parse(process.env.ADB_CMD) : [process.env.ADB || 'adb']);
const adbShell = (...args) => { const [bin, ...pre] = adbCmd(); return execFileSync(bin, [...pre, 'shell', ...args], { encoding: 'utf8', timeout: 30000 }); };
const gfx = (pkg, ...args) => { const [bin, ...pre] = adbCmd(); return execFileSync(bin, [...pre, 'shell', 'dumpsys', 'gfxinfo', pkg, ...args], { encoding: 'utf8', timeout: 30000, maxBuffer: 16 << 20 }); };

const readRows = (jsonFile) => (fs.existsSync(jsonFile) ? JSON.parse(fs.readFileSync(jsonFile, 'utf8')) : []);

/** Reads the app's frame stats now, saves the raw text as gfxinfo-<label>.txt and puts the parsed row into perf.json. */
function dump({ outDir, pkg, label }) {
  fs.mkdirSync(outDir, { recursive: true });
  const jsonFile = path.join(outDir, 'perf.json');
  const raw = gfx(pkg, 'framestats');
  fs.writeFileSync(path.join(outDir, 'gfxinfo-' + label + '.txt'), raw);
  const row = { label, ...parseGfxinfo(raw) };
  const rows = readRows(jsonFile);
  const i = rows.findIndex((r) => r.label === label);
  if (i >= 0) rows[i] = row; else rows.push(row);
  fs.writeFileSync(jsonFile, JSON.stringify(rows, null, 2));
  return row;
}

function serve({ outDir, pkg, port }) {
  fs.mkdirSync(outDir, { recursive: true });
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const label = u.searchParams.get('label') || '';
    const reply = (code, body) => { res.writeHead(code, { 'content-type': 'text/plain' }); res.end(body + '\n'); };
    // /animation?scale=0|1: the system's transition animation scale. 0 is what Reanimated reads as "reduce motion" (the app's loops stop):
    // a flow that wants the same build with its loops off sets it, then relaunches the app (the setting is read when the app starts).
    if (u.pathname === '/animation') {
      const scale = u.searchParams.get('scale');
      if (scale !== '0' && scale !== '1') return reply(400, 'scale is 0 or 1');
      try { adbShell('settings', 'put', 'global', 'transition_animation_scale', scale + '.0'); return reply(200, 'transition_animation_scale=' + scale); } catch (e) { return reply(500, 'adb failed: ' + String(e.message).slice(0, 200)); }
    }
    if (!SAFE_LABEL.test(label)) return reply(400, 'bad label');
    try {
      if (u.pathname === '/reset') { gfx(pkg, 'reset'); return reply(200, 'reset ' + label); }
      if (u.pathname === '/dump') {
        return reply(200, perfLines([dump({ outDir, pkg, label })])[0]);
      }
      return reply(404, 'unknown path');
    } catch (e) {
      return reply(500, 'adb failed: ' + String(e.message).slice(0, 200));
    }
  });
  server.listen(port, '127.0.0.1');
  return server;
}

function main() {
  const [cmd] = process.argv.slice(2);
  const outDir = process.env.PERF_OUT;
  if (!outDir) throw new Error('PERF_OUT is required');
  const pkg = process.env.PERF_PKG;
  const label = process.argv[3];
  if (cmd === 'serve' || cmd === 'reset' || cmd === 'dump') {
    if (!/^[A-Za-z0-9._]+$/.test(pkg || '')) throw new Error('PERF_PKG is required');
    if (cmd === 'serve') serve({ outDir, pkg, port: Number(process.env.PERF_PORT) || 18765 });
    else if (cmd === 'reset') gfx(pkg, 'reset');
    else if (!SAFE_LABEL.test(label || '')) throw new Error('dump needs a label');
    else console.log(perfLines([dump({ outDir, pkg, label })])[0]);
  } else if (cmd === 'report') {
    const jsonFile = path.join(outDir, 'perf.json');
    const startFile = path.join(outDir, 'startup.json');
    const startup = fs.existsSync(startFile) ? JSON.parse(fs.readFileSync(startFile, 'utf8')) : null;
    if (!fs.existsSync(jsonFile) && !startup) { console.log('perf: no capture was taken'); return; }
    const rows = readRows(jsonFile);
    fs.writeFileSync(path.join(outDir, 'perf.md'), (rows.length ? perfTable(rows) : '') + startupTable(startup));
    console.log([...perfLines(rows), ...(startup ? [startupLine(startup)] : [])].join('\n'));
  } else {
    throw new Error('usage: perf-gfx.mjs serve | reset | dump <label> | report');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(); } catch (e) { console.error('perf-gfx: ' + String(e.message).split('\n')[0].slice(0, 200)); process.exitCode = 1; }
}
