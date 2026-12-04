import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { keyFromEnv, openCache, sealCache, digestTree, setCcacheProp, setConfKeys, wrapCcache } from '../runner/app-cache.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'aqc-test-'));
const script = path.join(import.meta.dirname, '..', 'runner', 'app-cache.mjs');

test('seal then open restores the files; the sealed file holds nothing readable', async () => {
  const d = tmp(); const key = randomBytes(32);
  fs.mkdirSync(path.join(d, 'a', 'b'), { recursive: true });
  fs.writeFileSync(path.join(d, 'a', 'b', 'x.o'), 'SECRET-COMPILED-CODE-' + 'z'.repeat(5000));
  fs.writeFileSync(path.join(d, 'y.txt'), 'second');
  const f = path.join(d, 'out', 'c.enc');
  const n = await sealCache(key, f, d, ['a', 'y.txt', 'missing-dir']);
  assert.ok(n > 0 && n === fs.statSync(f).size);
  assert.ok(!fs.readFileSync(f).includes('SECRET-COMPILED-CODE'));
  const dest = tmp();
  assert.equal(await openCache(key, f, dest), 'opened');
  assert.equal(fs.readFileSync(path.join(dest, 'a', 'b', 'x.o'), 'utf8').slice(0, 21), 'SECRET-COMPILED-CODE-');
  assert.equal(fs.readFileSync(path.join(dest, 'y.txt'), 'utf8'), 'second');
});

test('a cache that does not open is a cold start and unpacks nothing: other key, flipped byte, truncated, not ours, missing', async () => {
  const d = tmp(); const key = randomBytes(32);
  fs.writeFileSync(path.join(d, 'x'), 'data'.repeat(1000));
  const f = path.join(d, 'c.enc');
  await sealCache(key, f, d, ['x']);
  const good = fs.readFileSync(f);
  const attempt = async (k, bytes) => { const dest = tmp(); const g = path.join(dest, '..', path.basename(dest) + '.enc'); fs.writeFileSync(g, bytes); const r = await openCache(k, g, dest); return [r, fs.readdirSync(dest).length]; };
  assert.deepEqual(await attempt(randomBytes(32), good), ['bad', 0]);
  const flipped = Buffer.from(good); flipped[20] ^= 1;
  assert.deepEqual(await attempt(key, flipped), ['bad', 0]);
  assert.deepEqual(await attempt(key, good.subarray(0, good.length - 5)), ['bad', 0]);
  assert.deepEqual(await attempt(key, Buffer.from('not a cache at all, just text, long enough to pass the size check')), ['bad', 0]);
  assert.equal(await openCache(key, path.join(d, 'nope.enc'), tmp()), 'missing');
});

test('sealing nothing writes no file', async () => {
  const d = tmp();
  assert.equal(await sealCache(randomBytes(32), path.join(d, 'c.enc'), d, ['nothing']), 0);
  assert.ok(!fs.existsSync(path.join(d, 'c.enc')));
});

test('keyFromEnv accepts only 64 hex digits', () => {
  assert.equal(keyFromEnv({}), null);
  assert.equal(keyFromEnv({ APP_QA_CACHE_KEY: 'abc' }), null);
  assert.equal(keyFromEnv({ APP_QA_CACHE_KEY: 'g'.repeat(64) }), null);
  assert.equal(keyFromEnv({ APP_QA_CACHE_KEY: 'a1'.repeat(32) }).length, 32);
});

test('the command line: no key = skipped with exit 0 (the build goes on cold); with a key a round trip works', () => {
  const d = tmp(); fs.writeFileSync(path.join(d, 'x'), 'hello');
  const run = (env, ...a) => spawnSync(process.execPath, [script, ...a], { encoding: 'utf8', env: { PATH: process.env.PATH, ...env } });
  const f = path.join(d, 'c.enc');
  let r = run({}, 'seal', f, d, 'x');
  assert.equal(r.status, 0); assert.match(r.stdout, /skipped/); assert.ok(!fs.existsSync(f));
  r = run({}, 'open', f, tmp());
  assert.equal(r.status, 0); assert.match(r.stdout, /skipped/);
  const env = { APP_QA_CACHE_KEY: randomBytes(32).toString('hex') };
  r = run(env, 'seal', f, d, 'x'); assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /sealed: \d+ bytes/);
  const dest = tmp();
  r = run(env, 'open', f, dest); assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /opened/);
  assert.equal(fs.readFileSync(path.join(dest, 'x'), 'utf8'), 'hello');
  r = run({ APP_QA_CACHE_KEY: randomBytes(32).toString('hex') }, 'open', f, tmp());
  assert.equal(r.status, 0); assert.match(r.stdout, /cold build/);
  assert.equal(run(env, 'bogus').status, 1);
});

test('props: sets apple.ccacheEnabled and keeps the other Podfile properties; creates the file when prebuild wrote none', () => {
  const d = tmp(); const f = path.join(d, 'Podfile.properties.json');
  fs.writeFileSync(f, JSON.stringify({ 'expo.jsEngine': 'hermes', 'newArchEnabled': 'true' }));
  const j = setCcacheProp(f);
  assert.deepEqual(JSON.parse(fs.readFileSync(f, 'utf8')), { 'expo.jsEngine': 'hermes', newArchEnabled: 'true', 'apple.ccacheEnabled': 'true' });
  assert.equal(j['apple.ccacheEnabled'], 'true');
  const g = path.join(d, 'new.json');
  setCcacheProp(g);
  assert.deepEqual(JSON.parse(fs.readFileSync(g, 'utf8')), { 'apple.ccacheEnabled': 'true' });
});

test('conf: sets keys in the ccache config, replaces an existing key, keeps the rest (React Native\'s sloppiness), rejects a bad setting', () => {
  const f = path.join(tmp(), 'ccache.conf');
  fs.writeFileSync(f, '# comment\r\nsloppiness = modules,time_macros\r\nfile_clone = true\r\nmax_size = 5G\r\n');
  const t = setConfKeys(f, ['cache_dir=/Users/runner/.ccache-app', 'max_size=1500M', 'compiler_check=%compiler% --version']);
  const lines = t.trim().split('\n');
  assert.ok(lines.includes('sloppiness = modules,time_macros') && lines.includes('file_clone = true') && lines.includes('# comment'));
  assert.ok(lines.includes('max_size = 1500M') && !lines.includes('max_size = 5G'));
  assert.ok(lines.includes('cache_dir = /Users/runner/.ccache-app') && lines.includes('compiler_check = %compiler% --version'));
  assert.equal(lines.filter((l) => l.startsWith('max_size')).length, 1);
  assert.throws(() => setConfKeys(f, ['nokeyvalue']), /bad ccache setting/);
  assert.throws(() => setConfKeys(f, ['Bad Key=1']), /bad ccache setting/);
  const g = path.join(tmp(), 'new.conf');
  setConfKeys(g, ['hash_dir=false']);
  assert.equal(fs.readFileSync(g, 'utf8'), 'hash_dir = false\n');
});

test('the command line: conf', () => {
  const f = path.join(tmp(), 'c.conf');
  const r = spawnSync(process.execPath, [script, 'conf', f, 'base_dir=/x', 'hash_dir=false'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /base_dir, hash_dir/);
  assert.equal(fs.readFileSync(f, 'utf8'), 'base_dir = /x\nhash_dir = false\n');
});

test('wrap: both React Native wrappers call ccache by its path (Xcode does not pass CCACHE_BINARY on); a changed script is an error', () => {
  const d = tmp();
  for (const f of ['ccache-clang.sh', 'ccache-clang++.sh']) fs.writeFileSync(path.join(d, f), '#!/bin/sh\nSCRIPT_DIR=x\nexec $CCACHE_BINARY ' + (f.includes('++') ? 'clang++' : 'clang') + ' "$@"\n');
  assert.equal(wrapCcache(d, '/opt/homebrew/bin/ccache'), 2);
  assert.match(fs.readFileSync(path.join(d, 'ccache-clang.sh'), 'utf8'), /^exec "\/opt\/homebrew\/bin\/ccache" clang "\$@"$/m);
  assert.match(fs.readFileSync(path.join(d, 'ccache-clang++.sh'), 'utf8'), /^exec "\/opt\/homebrew\/bin\/ccache" clang\+\+ "\$@"$/m);
  assert.throws(() => wrapCcache(d, '/x/ccache'), /no "exec \$CCACHE_BINARY" line/);
  const r = spawnSync('bash', ['-n', path.join(d, 'ccache-clang.sh')], { encoding: 'utf8' });
  assert.equal(r.status, 0);
});

test('sealCache reports progress while tar output flows (the seal step logs it, so a stuck step shows where it stood)', async () => {
  const d = tmp(); fs.writeFileSync(path.join(d, 'big.bin'), randomBytes(3 << 20));
  const seen = [];
  await sealCache(randomBytes(32), path.join(d, 'c.enc'), d, ['big.bin'], (n) => seen.push(n));
  assert.ok(seen.length >= 1 && seen.every((n, i) => i === 0 || n > seen[i - 1]) && seen.at(-1) > 3 << 20);
});

test('digestTree ignores ccache counters and temp files, sees a new or resized object; an unchanged cache is not sealed again', () => {
  const d = tmp(); const cc = path.join(d, '.ccache-app');
  fs.mkdirSync(path.join(cc, '0', '1'), { recursive: true }); fs.mkdirSync(path.join(cc, 'tmp'));
  fs.writeFileSync(path.join(cc, '0', '1', 'abc.R'), 'object-1'); fs.writeFileSync(path.join(cc, '0', 'stats'), '1 2 3');
  const a = digestTree(d, ['.ccache-app', 'missing']);
  fs.writeFileSync(path.join(cc, '0', 'stats'), 'counters changed 999'); fs.writeFileSync(path.join(cc, 'tmp', 'x'), 'temp');
  assert.equal(digestTree(d, ['.ccache-app', 'missing']), a);
  fs.writeFileSync(path.join(cc, '0', '1', 'def.R'), 'object-2');
  assert.notEqual(digestTree(d, ['.ccache-app']), a);
  // command line: snap, then seal with the snapshot
  const env = { APP_QA_CACHE_KEY: randomBytes(32).toString('hex') };
  const run = (e, ...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, ...env, ...e } });
  const snap = path.join(d, 'cache.snap'); const sealed = path.join(d, 'out', 'c.enc');
  assert.equal(run({}, 'snap', snap, d, '.ccache-app').status, 0);
  fs.mkdirSync(path.dirname(sealed), { recursive: true }); fs.writeFileSync(sealed, 'the file restored from the cache');
  let r = run({ APP_CACHE_SNAPSHOT: snap }, 'seal', sealed, d, '.ccache-app');
  assert.match(r.stdout, /unchanged since it was opened/); assert.ok(!fs.existsSync(sealed));
  fs.writeFileSync(path.join(cc, '0', '1', 'ghi.R'), 'object-3');
  r = run({ APP_CACHE_SNAPSHOT: snap }, 'seal', sealed, d, '.ccache-app');
  assert.match(r.stdout, /sealed: \d+ bytes/); assert.ok(fs.statSync(sealed).size > 28);
  fs.rmSync(sealed); r = run({}, 'seal', sealed, d, '.ccache-app');
  assert.match(r.stdout, /sealed: /, 'no snapshot (a cold start) always saves');
});
