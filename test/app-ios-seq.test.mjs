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
