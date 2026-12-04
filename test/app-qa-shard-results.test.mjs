import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { downloadAll, openArtifacts, seal, summarize, tarBin } from '../bin/app-qa-lib.mjs';

const tick = () => new Promise((r) => setImmediate(r));

test('downloadAll: every name once, never more than the limit at the same time', async () => {
  let running = 0;
  let peak = 0;
  const done = [];
  await downloadAll(Array.from({ length: 12 }, (_, i) => 'a' + i), async (n) => { running++; peak = Math.max(peak, running); await tick(); await tick(); running--; done.push(n); }, { concurrency: 5 });
  assert.equal(peak, 5);
  assert.deepEqual(done.sort(), Array.from({ length: 12 }, (_, i) => 'a' + i).sort());
});

test('downloadAll: a throttled download is retried with the backoff, after its leftovers were removed', async () => {
  const waits = [];
  const cleaned = [];
  const attempts = { a: 0, b: 0 };
  await downloadAll(['a', 'b'], async (n) => { if (++attempts[n] <= (n === 'a' ? 2 : 0)) throw new Error('HTTP 503: Egress is over the account limit'); }, {
    concurrency: 2, wait: async (ms) => { waits.push(ms); }, cleanup: (n) => cleaned.push(n), log: () => {},
  });
  assert.deepEqual(attempts, { a: 3, b: 1 });
  assert.deepEqual(waits, [30000, 60000]);
  assert.deepEqual(cleaned, ['a', 'a']);
});

test('downloadAll: a transient error that never ends is thrown after the retries; a missing artifact at once and nothing new starts', async () => {
  await assert.rejects(downloadAll(['a'], async () => { throw new Error('HTTP 502'); }, { retries: 2, wait: async () => {}, log: () => {} }), /502/);
  const started = [];
  await assert.rejects(downloadAll(['a', 'b', 'c', 'd'], async (n) => { started.push(n); if (n === 'a') throw new Error('no valid artifacts found to download'); await tick(); }, { concurrency: 1, wait: async () => { assert.fail('not retried'); } }), /no valid artifacts/);
  assert.deepEqual(started, ['a']);
});

test('an iOS shard artifact unpacks into the per-flow folders the summary reads; a failing flow does not hide the others', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shard-art-'));
  const key = randomBytes(32);
  const src = path.join(root, 'out');
  const flow = (pass, name, body) => { const d = path.join(src, 'ios-' + pass + '-' + name); fs.mkdirSync(path.join(d, 'maestro'), { recursive: true }); fs.writeFileSync(path.join(d, 'junit.xml'), body); fs.writeFileSync(path.join(d, 'checks.txt'), 'app_kb=1\n'); };
  flow('light', 'one', '<testsuites><testsuite><testcase name="one" time="5"/></testsuite></testsuites>');
  flow('light', 'two', '<testsuites><testsuite><testcase name="two" time="9"><failure message="boom">boom</failure></testcase></testsuite></testsuites>');
  flow('dark', 'one', '<testsuites><testsuite><testcase name="one" time="6"/></testsuite></testsuites>');
  execFileSync(tarBin, ['-czf', 'shard.tgz', '-C', 'out', '.'], { cwd: root });
  const outDir = path.join(root, 'results');
  const art = path.join(outDir, 'res-ios-shard-2');
  fs.mkdirSync(art, { recursive: true });
  fs.writeFileSync(path.join(art, 'ios-shard-2.enc'), seal(key, fs.readFileSync(path.join(root, 'shard.tgz'))));
  const lines = [];
  openArtifacts({ outDir, key, work: root, log: (s) => lines.push(s) });
  assert.ok(fs.existsSync(path.join(outDir, 'ios-light-one', 'junit.xml')));
  assert.ok(fs.existsSync(path.join(outDir, 'ios-light-two', 'maestro')));
  assert.ok(!fs.existsSync(art), 'the sealed folder is removed');
  const ok = summarize({ outDir, platform: 'ios', shards: [{ flow: 'one', pass: 'light' }, { flow: 'two', pass: 'light' }, { flow: 'one', pass: 'dark' }, { flow: 'three', pass: 'dark' }], log: (s) => lines.push(s) });
  assert.equal(ok, false);
  assert.ok(lines.some((l) => l === 'ios/light: ok   one'));
  assert.ok(lines.some((l) => /^ios\/light: FAIL two - boom/.test(l)));
  assert.ok(lines.some((l) => l === 'ios/dark: ok   one'));
  assert.ok(lines.some((l) => l === 'ios/dark three: no results'));
  fs.rmSync(root, { recursive: true, force: true });
});
