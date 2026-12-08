import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

// runner/app-ios-seq.sh serves Codemagic (one session, exit code = status) and the GitHub iOS shards (one Maestro run per
// flow, a failed flow is a result in its junit.xml, not a failed step).
const root = path.join(import.meta.dirname, '..');
const src = fs.readFileSync(path.join(root, 'runner', 'app-ios-seq.sh'), 'utf8');

test('the iOS runner scripts are valid bash', () => {
  for (const s of ['app-ios-seq.sh', 'app-ios.sh', 'app-maestro-install.sh']) {
    const r = spawnSync('bash', ['-n', path.join(root, 'runner', s)], { encoding: 'utf8' });
    assert.equal(r.status, 0, s + ': ' + r.stderr);
  }
});

test('the script ends only through verdict, never a raw exit $status', () => {
  assert.ok(!/exit \$status/.test(src));
  assert.equal((src.match(/^verdict \$status$/gm) || []).length, 1);
});

test('verdict: Codemagic keeps the exit code; with JUNIT_VERDICT a failed flow passes the step, a flow without junit.xml fails it', () => {
  const line = src.split('\n').find((l) => l.startsWith('verdict() '));
  assert.ok(line, 'verdict() missing');
  const run = (env, folders, status) => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'seq-'));
    for (const [name, junit] of Object.entries(folders)) {
      fs.mkdirSync(path.join(cwd, 'out', name), { recursive: true });
      if (junit) fs.writeFileSync(path.join(cwd, 'out', name, 'junit.xml'), '<testsuites/>');
    }
    const r = spawnSync('bash', ['-c', line + '\nverdict ' + status], { cwd, env: { ...process.env, ...env }, encoding: 'utf8' });
    fs.rmSync(cwd, { recursive: true, force: true });
    return r.status;
  };
  const both = { 'ios-light-a': true, 'ios-dark-a': true };
  assert.equal(run({}, both, 1), 1);
  assert.equal(run({}, both, 0), 0);
  assert.equal(run({ JUNIT_VERDICT: '1' }, both, 1), 0);
  assert.equal(run({ JUNIT_VERDICT: '1' }, { ...both, 'ios-light-b': false }, 0), 1);
});

test('each mode: one Maestro run per flow into its own folder, checks copied to every flow', () => {
  assert.match(src, /run_each\(\)/);
  assert.match(src, /out\/ios-\$pass-\$f/);
  assert.match(src, /cp out\/ios-checks.txt "\$\{d\}checks.txt"/);
});

// ---- timeouts, retry, shard deadline (written in bash for macOS; these run on the machines that have bash and perl)
const have = (c) => spawnSync(c, ['--version'], { encoding: 'utf8' }).status === 0 || spawnSync('perl', ['-v']).status === 0;

test('with_timeout: a command that outlives its limit is killed with exit 124, a normal exit code passes through', { skip: !have('perl') }, () => {
  const start = src.indexOf('with_timeout() {');
  const fn = src.slice(start, src.indexOf('\n}\n', start) + 3);
  const run = (cmd) => spawnSync('bash', ['-c', fn + '\n' + cmd], { encoding: 'utf8', timeout: 20000 });
  assert.equal(run('with_timeout 1 sleep 30').status, 124);
  assert.equal(run('with_timeout 5 bash -c "exit 3"').status, 3);
  assert.equal(run('with_timeout 5 true').status, 0);
});

test('each mode: per-flow timeout, one retry after a simulator restart, a synthetic junit when the retry hangs, shard deadline marks not-run', () => {
  assert.match(src, /APP_QA_FLOW_TIMEOUT:-480/);
  assert.match(src, /APP_QA_SHARD_MINUTES:-50/);
  assert.match(src, /xcrun simctl shutdown "\$UDID"/);
  assert.match(src, /infra-retry/);
  assert.match(src, /infra: timeout/);
  assert.match(src, /not-run/);
});

test('synthetic_junit writes a failing testcase that summarize reads as a red flow', async () => {
  const start = src.indexOf('synthetic_junit() {');
  const fn = src.slice(start, src.indexOf('\n}\n', start) + 3);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seq-syn-'));
  const r = spawnSync('bash', ['-c', fn + '\nsynthetic_junit "$0" flowx "infra: timeout (exit 124)"', dir], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const { summarizeFlows } = await import('../bin/app-qa-lib.mjs');
  fs.mkdirSync(path.join(dir, 'ios-light-flowx'));
  fs.renameSync(path.join(dir, 'junit.xml'), path.join(dir, 'ios-light-flowx', 'junit.xml'));
  const lines = [];
  const res = summarizeFlows({ outDir: dir, platform: 'ios', shards: [{ flow: 'flowx', pass: 'light' }], log: (l) => lines.push(l) });
  fs.rmSync(dir, { recursive: true, force: true });
  assert.equal(res.red, 1);
  assert.ok(lines.some((l) => /FAIL flowx - infra: timeout/.test(l)), lines.join('\n'));
});

test('flow_limit: the env limit wins, else the flow\'s "timeout" in SHARDS, else 480', () => {
  const lf = src.replace(/\r\n/g, '\n'); // a Windows checkout has CRLF
  const start = lf.indexOf('flow_limit() {');
  const fn = lf.slice(start, lf.indexOf('\n}\n', start) + 3);
  const shards = JSON.stringify([{ flow: 'a', pass: 'light', timeout: 951 }, { flow: 'b', pass: 'light' }, { flow: 'a', pass: 'dark', timeout: 99999 }, { flow: 'c', pass: 'light', timeout: 'x' }]);
  const run = (env, pass, flow) => spawnSync('bash', ['-c', 'FLOW_TIMEOUT=${APP_QA_FLOW_TIMEOUT:-480}\n' + fn + '\nflow_limit "$0" "$1"', pass, flow], { env: { ...process.env, SHARDS: shards, ...env }, encoding: 'utf8' }).stdout.trim();
  assert.equal(run({}, 'light', 'a'), '951');
  assert.equal(run({}, 'light', 'b'), '480');
  assert.equal(run({}, 'dark', 'a'), '480'); // out of range: ignored
  assert.equal(run({}, 'light', 'c'), '480');
  assert.equal(run({}, 'light', 'nope'), '480');
  assert.equal(run({ APP_QA_FLOW_TIMEOUT: '120' }, 'light', 'a'), '120');
  assert.equal(run({ SHARDS: 'not json' }, 'light', 'a'), '480');
});
