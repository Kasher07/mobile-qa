import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { parseGfxinfo, perfLines, perfTable } from '../runner/perf-gfx.mjs';
import { summarize } from '../bin/app-qa-lib.mjs';

// What `adb shell dumpsys gfxinfo <package>` prints (Android 15), trimmed to the summary block the parser reads.
const SAMPLE = `Applications Graphics Acceleration Info:
Uptime: 1234567 Realtime: 1234567

** Graphics info for pid 4242 [vn.thanhnienpth.app] **

Stats since: 1234500000000ns
Total frames rendered: 612
Janky frames: 87 (14.22%)
Janky frames (legacy): 120 (19.61%)
50th percentile: 9ms
90th percentile: 24ms
95th percentile: 34ms
99th percentile: 81ms
50th gpu percentile: 3ms
90th gpu percentile: 7ms
95th gpu percentile: 9ms
99th gpu percentile: 20ms
Number Missed Vsync: 31
Number High input latency: 2
Number Slow UI thread: 40
Number Slow bitmap uploads: 1
Number Slow issue draw commands: 22
Number Frame deadline missed: 80
HISTOGRAM: 5ms=10 6ms=20
---PROFILEDATA---
Flags,FrameTimelineVsyncId,IntendedVsync
0,1,2
---PROFILEDATA---
`;

test('parseGfxinfo reads totals, janky share, percentiles and counters', () => {
  const r = parseGfxinfo(SAMPLE);
  assert.equal(r.ok, true);
  assert.equal(r.totalFrames, 612);
  assert.equal(r.jankyFrames, 87);
  assert.equal(r.jankyPercent, 14.22);
  assert.deepEqual([r.p50, r.p90, r.p95, r.p99], [9, 24, 34, 81]);
  assert.deepEqual([r.gpuP50, r.gpuP99], [3, 20]);
  assert.equal(r.slowUiThread, 40);
  assert.equal(r.slowIssueDrawCommands, 22);
  assert.equal(r.missedVsync, 31);
  assert.equal(r.frameDeadlineMissed, 80);
});

test('parseGfxinfo: an app that drew nothing (or no text) is not ok, never a crash', () => {
  assert.equal(parseGfxinfo('').ok, false);
  assert.equal(parseGfxinfo(null).totalFrames, null);
  const idle = parseGfxinfo('Total frames rendered: 0\nJanky frames: 0 (0.00%)\n50th percentile: 0ms\n');
  assert.equal(idle.ok, true);
  assert.equal(idle.totalFrames, 0);
});

test('perfTable and perfLines print one row per label', () => {
  const rows = [{ label: 'hom-nay', ...parseGfxinfo(SAMPLE) }, { label: 'lich', ok: false, error: 'no process' }];
  const t = perfTable(rows).trim().split('\n');
  assert.equal(t.length, 4);
  assert.match(t[2], /^\| hom-nay \| 612 \| 87 \| 14.22 \| 9 \| 24 \| 34 \| 81 \| 40 \| 22 \| 31 \|$/);
  const lines = perfLines(rows);
  assert.match(lines[0], /^perf hom-nay: 612 frames, janky 87 \(14.22%\), p50\/p90\/p95\/p99 9\/24\/34\/81 ms/);
  assert.match(lines[1], /no frame numbers \(no process\)/);
});

test('summarize prints the perf rows of a shard that has them and still reads its junit', () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'perf-'));
  const dir = path.join(out, 'android-light-perf-a');
  fs.mkdirSync(path.join(dir, 'perf'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'junit.xml'), '<testsuites><testsuite><testcase name="perf-a"/></testsuite></testsuites>');
  fs.writeFileSync(path.join(dir, 'perf', 'perf.json'), JSON.stringify([{ label: 'flow', ...parseGfxinfo(SAMPLE) }]));
  const lines = [];
  const ok = summarize({ outDir: out, platform: 'android', shards: [{ flow: 'perf-a', pass: 'light' }], log: (s) => lines.push(s) });
  fs.rmSync(out, { recursive: true, force: true });
  assert.equal(ok, true);
  assert.ok(lines.some((l) => /android\/light perf-a perf flow: 612 frames/.test(l)), lines.join('\n'));
});

test('the workflow passes perf to the Android shard and app-android.sh keeps it opt-in', () => {
  const root = path.join(import.meta.dirname, '..');
  // A Windows checkout has CRLF line ends (core.autocrlf): compare the text as it is in git
  const wf = fs.readFileSync(path.join(root, '.github/workflows/app-qa.yml'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(wf, /perf:\n\s+description:[^\n]*\n\s+default: ''/);
  assert.match(wf, /PERF: \$\{\{ inputs.perf \}\}/);
  const sh = fs.readFileSync(path.join(root, 'runner/app-android.sh'), 'utf8').replace(/\r\n/g, '\n');
  assert.equal((sh.match(/\[ "\$\{PERF:-\}" = 1 \]/g) || []).length, 2);
});

test('perf-gfx serve: /reset and /dump over HTTP read adb, save the raw text and the parsed row', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'perf-srv-'));
  const fake = path.join(dir, 'adb.mjs');
  fs.writeFileSync(fake, "if (process.argv.at(-1) === 'reset') process.exit(0); process.stdout.write(" + JSON.stringify(SAMPLE) + ');');
  const port = 20000 + Math.floor(Math.random() * 20000);
  const env = { ...process.env, ADB_CMD: JSON.stringify([process.execPath, fake]), PERF_OUT: path.join(dir, 'out'), PERF_PKG: 'vn.test.app', PERF_PORT: String(port) };
  const srv = spawn(process.execPath, [path.join(import.meta.dirname, '../runner/perf-gfx.mjs'), 'serve'], { env, stdio: 'ignore' });
  try {
    let up = false;
    for (let i = 0; i < 50 && !up; i++) { try { await fetch('http://127.0.0.1:' + port + '/reset?label=a'); up = true; } catch { await new Promise((r) => setTimeout(r, 100)); } }
    assert.ok(up, 'server did not start');
    const dump = await (await fetch('http://127.0.0.1:' + port + '/dump?label=hom-nay')).text();
    assert.match(dump, /^perf hom-nay: 612 frames/);
    assert.equal((await fetch('http://127.0.0.1:' + port + '/dump?label=..%2Fx')).status, 400);
    assert.equal((await fetch('http://127.0.0.1:' + port + '/animation?scale=0')).status, 200);
    assert.equal((await fetch('http://127.0.0.1:' + port + '/animation?scale=7')).status, 400);
    const rows = JSON.parse(fs.readFileSync(path.join(dir, 'out', 'perf.json'), 'utf8'));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].p99, 81);
    assert.ok(fs.existsSync(path.join(dir, 'out', 'gfxinfo-hom-nay.txt')));
  } finally {
    srv.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
