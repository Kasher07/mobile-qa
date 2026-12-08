import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cancelledFromOutside, summarizeFlows, timedOutJobs, verdictExitCode } from '../bin/app-qa-lib.mjs';
import { packShards } from '../bin/app-qa-shards.mjs';

const job = (name, conclusion, minutes) => ({ name, conclusion, startedAt: '2026-12-08T10:00:00Z', completedAt: new Date(Date.parse('2026-12-08T10:00:00Z') + minutes * 60000).toISOString() });
const run = (conclusion, jobs) => ({ status: 'completed', conclusion, jobs });

test('a job cancelled by its timeout (GitHub says cancelled after ~60 min) is a timeout, not an outside cancel', () => {
  const v = run('cancelled', [job('ios shard 1', 'cancelled', 60), job('ios shard 2', 'success', 12)]);
  assert.deepEqual(timedOutJobs(v).map((j) => j.name), ['ios shard 1']);
  assert.equal(cancelledFromOutside(v), null);
  // a quick cancel is still an outside cancel
  assert.match(cancelledFromOutside(run('cancelled', [job('ios shard 1', 'cancelled', 4)])), /cancelled from outside/);
  assert.deepEqual(timedOutJobs(run('cancelled', [job('a', 'timed_out', 1)])).map((j) => j.name), ['a']);
  assert.deepEqual(timedOutJobs(null), []);
});

function results(flows) { // flows: { 'ios-light-a': 'pass'|'fail'|'none'|'not-run' }
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'partial-'));
  for (const [name, kind] of Object.entries(flows)) {
    const d = path.join(out, name); fs.mkdirSync(d);
    if (kind === 'pass') fs.writeFileSync(path.join(d, 'junit.xml'), '<testsuites><testsuite><testcase id="x" name="x"/></testsuite></testsuites>');
    if (kind === 'fail') fs.writeFileSync(path.join(d, 'junit.xml'), '<testsuites><testsuite><testcase id="x" name="x"><failure>boom</failure></testcase></testsuite></testsuites>');
    if (kind === 'not-run') fs.writeFileSync(path.join(d, 'not-run'), 'not-run');
  }
  return out;
}
const shards = (...n) => n.map((flow) => ({ flow, pass: 'light' }));

test('partial download: green shards keep their verdict, a flow without junit.xml is "no verdict", never a pass', () => {
  const out = results({ 'ios-light-a': 'pass', 'ios-light-b': 'none', 'ios-light-c': 'not-run' });
  const lines = [];
  const r = summarizeFlows({ outDir: out, platform: 'ios', shards: shards('a', 'b', 'c'), log: (l) => lines.push(l) });
  fs.rmSync(out, { recursive: true, force: true });
  assert.equal(r.ok, false);
  assert.deepEqual(r.flows.map((f) => f.verdict), ['green', 'no verdict', 'no verdict']);
  assert.ok(lines.some((l) => /ios\/light c: not run/.test(l)));
  assert.equal(verdictExitCode(r), 2);
});

test('exit codes: red wins (1), then no verdict (2), all green is 0', () => {
  const sum = (flows, names) => { const out = results(flows); const r = summarizeFlows({ outDir: out, platform: 'ios', shards: shards(...names), log: () => {} }); fs.rmSync(out, { recursive: true, force: true }); return r; };
  assert.equal(verdictExitCode(sum({ 'ios-light-a': 'pass', 'ios-light-b': 'pass' }, ['a', 'b'])), 0);
  assert.equal(verdictExitCode(sum({ 'ios-light-a': 'pass', 'ios-light-b': 'fail' }, ['a', 'b'])), 1);
  assert.equal(verdictExitCode(sum({ 'ios-light-a': 'fail', 'ios-light-b': 'none' }, ['a', 'b'])), 1);
  assert.equal(verdictExitCode(sum({}, [])), 2); // nothing planned: no verdict
});

test('shard seeding: with no history the widget step is planned long and gets its own shard; flows spread evenly', () => {
  const plan = [...shards('a', 'b', 'c', 'd', 'e', 'f'), { flow: 'home', pass: 'widgets' }];
  const g = packShards(plan, 3);
  assert.equal(g.length, 3);
  assert.deepEqual(g.find((x) => x.some((s) => s.pass === 'widgets')).map((s) => s.pass), ['widgets']);
  assert.deepEqual(g.filter((x) => x[0].pass !== 'widgets').map((x) => x.length), [3, 3]);
  // a single shard keeps everything together; widgets alone is one group
  assert.equal(packShards(plan, 1).length, 1);
  assert.equal(packShards([{ flow: 'home', pass: 'widgets' }], 4).length, 1);
});
