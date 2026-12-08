import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { cancelledFromOutside, clearStaleResults, evidenceJobs, neverStartedJobs, noteQueued, rerunDecision, unacquiredJobs } from '../bin/app-qa-lib.mjs';

const MSG = 'The job was not acquired by Runner of type hosted even after multiple attempts';
const job = (name, conclusion, id, steps = [{ name: 'Set up job', startedAt: '2026-12-08T14:30:00Z' }], extra = {}) => ({ name, conclusion, status: conclusion ? 'completed' : 'queued', databaseId: id, steps, ...extra });
// What GitHub reported for run 48080877900 (2026-12-08): shard 2 never ran a step and was cancelled after 15 minutes.
const run3 = { status: 'completed', conclusion: 'cancelled', jobs: [job('ios-app', 'success', 1), job('ios shard 3', 'success', 2), job('ios shard 2', 'cancelled', 3, [])] };

test('a job GitHub gave no runner is found by its annotation, not by being cancelled', () => {
  assert.deepEqual(unacquiredJobs(run3, { 3: [MSG] }).map((j) => j.name), ['ios shard 2']);
  assert.deepEqual(neverStartedJobs(run3).map((j) => j.name), ['ios shard 2']);
  // cancelled from outside: the same shape, but no such annotation
  assert.deepEqual(unacquiredJobs(run3, { 3: ['The run was canceled by @someone'] }), []);
  assert.deepEqual(unacquiredJobs(run3, {}), []);
  // a job that ran steps and was cancelled (a timeout) is not "no runner", whatever its annotations say
  const ran = { jobs: [job('ios shard 1', 'cancelled', 4)] };
  assert.deepEqual(unacquiredJobs(ran, { 4: [MSG] }), []);
  assert.deepEqual(neverStartedJobs(ran), []);
  // a step that GitHub reports with the zero date did not start either
  const zero = { jobs: [job('ios shard 2', 'cancelled', 3, [{ name: 'Set up job', startedAt: '0001-01-01T00:00:00Z' }])] };
  assert.equal(unacquiredJobs(zero, { 3: [MSG] }).length, 1);
  assert.deepEqual(unacquiredJobs(null), []);
});

test('re-run decision: keep waiting while the budget and the re-run count allow, say why otherwise', () => {
  assert.deepEqual(rerunDecision({ unacquired: 0, reruns: 0, elapsedMin: 20 }), { rerun: false, why: '' });
  assert.equal(rerunDecision({ unacquired: 1, reruns: 0, elapsedMin: 20 }).rerun, true);
  assert.equal(rerunDecision({ unacquired: 4, reruns: 2, elapsedMin: 60, maxReruns: 3 }).rerun, true);
  const last = rerunDecision({ unacquired: 1, reruns: 3, elapsedMin: 60, maxReruns: 3 });
  assert.equal(last.rerun, false);
  assert.match(last.why, /after 3 re-runs/);
  const late = rerunDecision({ unacquired: 1, reruns: 0, elapsedMin: 100, budgetMin: 100 });
  assert.equal(late.rerun, false);
  assert.match(late.why, /waiting budget of 100 min/);
  assert.equal(rerunDecision({ unacquired: 1, reruns: 0, maxReruns: 0, elapsedMin: 1 }).rerun, false); // APP_QA_RERUNS=0
});

test('noteQueued reports a job only after it waited, and forgets it once it runs', () => {
  const seen = new Map();
  const t = Date.parse('2026-12-08T14:30:00Z');
  const queued = (...names) => names.map((n) => ({ name: n, status: 'queued', conclusion: '' }));
  assert.deepEqual(noteQueued(seen, queued('ios shard 1', 'ios shard 2'), t), []);
  assert.deepEqual(noteQueued(seen, queued('ios shard 1', 'ios shard 2'), t + 4 * 60000), []);
  assert.deepEqual(noteQueued(seen, queued('ios shard 1', 'ios shard 2'), t + 6 * 60000), [{ name: 'ios shard 1', min: 6 }, { name: 'ios shard 2', min: 6 }]);
  // shard 1 got a runner: it drops out and its clock restarts if it were queued again
  const now = [{ name: 'ios shard 1', status: 'in_progress', conclusion: '' }, ...queued('ios shard 2')];
  assert.deepEqual(noteQueued(seen, now, t + 11 * 60000), [{ name: 'ios shard 2', min: 11 }]);
  assert.deepEqual([...seen.keys()], ['ios shard 2']);
  assert.deepEqual(noteQueued(seen, [], t + 12 * 60000), []);
  assert.equal(seen.size, 0);
});

test('a run cancelled for want of a runner is still told apart from one cancelled from outside', () => {
  // the existing outside-cancel reading is unchanged (bin/app-qa.mjs skips it when a job had no runner)
  assert.ok(cancelledFromOutside(run3));
});

test('evidence: logs of every job that did not succeed, plus the shards holding a red or verdict-less flow', () => {
  const jobs = [job('ios-app', 'success', 1), job('ios shard 1', 'success', 2), job('ios shard 2', 'cancelled', 3, []), job('ios shard 3', 'success', 4), job('android-app', 'skipped', 5), job('ios shard 4', 'failure', 6)];
  assert.deepEqual(evidenceJobs(jobs).map((j) => j.name), ['ios shard 2', 'ios shard 4']);
  assert.deepEqual(evidenceJobs(jobs, ['ios shard 1']).map((j) => j.name), ['ios shard 1', 'ios shard 2', 'ios shard 4']);
  assert.deepEqual(evidenceJobs([job('ios shard 1', 'success', 2)]), []);
  assert.deepEqual(evidenceJobs(null), []);
});

test('job-logs is a result folder of this tool: an earlier run\'s logs are cleared before a new run', () => {
  const out = fs.mkdtempSync(path.join(import.meta.dirname, '..', 'tmp-queue-'));
  try {
    fs.mkdirSync(path.join(out, 'job-logs'));
    fs.writeFileSync(path.join(out, 'job-logs', 'a.log'), 'old');
    fs.writeFileSync(path.join(out, 'mine.txt'), 'keep');
    assert.deepEqual(clearStaleResults(out), ['job-logs']);
    assert.ok(fs.existsSync(path.join(out, 'mine.txt')));
  } finally { fs.rmSync(out, { recursive: true, force: true }); }
});

test('app-qa deletes a run that did not end green only after its job logs are on disk', () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, '..', 'bin', 'app-qa.mjs'), 'utf8');
  const body = src.slice(src.indexOf('function cleanup()'));
  const logs = body.indexOf('saveJobLogs()');
  const del = body.indexOf("gh(['run', 'delete'");
  assert.ok(logs > 0 && del > logs, 'logs are saved before the run is deleted');
  assert.match(body, /nonGreen && !\(await saveJobLogs\(\)\)/);
  assert.match(src, /'api', '--allow-escape-sequences', 'repos\/' \+ REPO \+ '\/actions\/jobs\//); // Actions logs hold ANSI escapes: gh api refuses them without the flag (2026-12-08)
  // the run is never cancelled by a second call: only this call's own run id is cancelled
  assert.equal((src.match(/'run', 'cancel'/g) || []).length, 2); // the abandoned-run sweep (older than 180 min) and the call's own cleanup
  assert.match(src, /ageMin\(r\.createdAt\) > 180\) \{ try \{ gh\(\['run', 'cancel'/);
});
