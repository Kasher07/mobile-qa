import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const root = path.join(import.meta.dirname, '..');
const shim = path.join(root, 'runner', 'pod-ccache.sh');
const cache = path.join(root, 'runner', 'app-cache.mjs');
const posix = (p) => p.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_, d) => '/' + d.toLowerCase());

// A fake "real pod" records its arguments and the Podfile.properties.json it sees; the shim is first in PATH.
function run(args, { props = true, withJs = true } = {}) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pod-shim-'));
  const shimDir = path.join(d, 'shim'); const realDir = path.join(d, 'real'); const ios = path.join(d, 'ios');
  for (const x of [shimDir, realDir, ios]) fs.mkdirSync(x);
  fs.copyFileSync(shim, path.join(shimDir, 'pod'));
  fs.writeFileSync(path.join(realDir, 'pod'), '#!/bin/bash\necho "REAL $*" >> "' + posix(path.join(d, 'calls.txt')) + '"\n[ -f Podfile.properties.json ] && cat Podfile.properties.json >> "' + posix(path.join(d, 'calls.txt')) + '"\nexit 0\n');
  if (props) fs.writeFileSync(path.join(ios, 'Podfile.properties.json'), '{"expo.jsEngine":"hermes"}');
  const conf = path.join(d, 'node_modules', 'react-native', 'scripts', 'xcode', 'ccache.conf');
  fs.mkdirSync(path.dirname(conf), { recursive: true });
  for (const f of ['ccache-clang.sh', 'ccache-clang++.sh']) fs.writeFileSync(path.join(path.dirname(conf), f), 'exec $CCACHE_BINARY clang "$@"\n');
  fs.writeFileSync(path.join(realDir, 'ccache'), '#!/bin/bash\n'); fs.writeFileSync(conf, 'sloppiness = modules\nmax_size = 5G\n');
  const sep = ':';
  const r = spawnSync('bash', ['-c', 'chmod +x "$S/pod" "$R/pod"; cd "$I" && PATH="$S:$R:$PATH" pod ' + args], {
    encoding: 'utf8', env: { ...process.env, MSYS_NO_PATHCONV: '1', MSYS2_ARG_CONV_EXCL: '*', S: posix(shimDir), R: posix(realDir), I: posix(ios), ...(withJs ? { CCACHE_APP_CACHE_JS: cache.replace(/\\/g, '/'), CCACHE_APP_DIR: '/Users/runner/.ccache-app', CCACHE_APP_BASE: '/Users/runner/work/_temp/eas-build' } : {}) },
  });
  const calls = fs.existsSync(path.join(d, 'calls.txt')) ? fs.readFileSync(path.join(d, 'calls.txt'), 'utf8') : '';
  return { status: r.status, calls, stderr: r.stderr, sep, conf: fs.readFileSync(conf, 'utf8'), wrapper: fs.readFileSync(path.join(path.dirname(conf), 'ccache-clang.sh'), 'utf8') };
}

test('pod shim is valid bash', () => {
  assert.equal(spawnSync('bash', ['-n', shim], { encoding: 'utf8' }).status, 0);
});

test('pod install: ccache is switched on in Podfile.properties.json, then the real pod runs with the same arguments', () => {
  const r = run('install --repo-update');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.calls, /REAL install --repo-update/);
  assert.match(r.calls, /"apple.ccacheEnabled": "true"/);
  assert.match(r.calls, /"expo.jsEngine": "hermes"/);
  for (const l of ['sloppiness = modules', 'max_size = 1500M', 'cache_dir = /Users/runner/.ccache-app', 'base_dir = /Users/runner/work/_temp/eas-build', 'hash_dir = false']) assert.ok(r.conf.split('\n').includes(l), l + ' in ' + JSON.stringify(r.conf));
  assert.ok(!r.conf.includes('5G'));
  assert.match(r.wrapper, /^exec ".*\/real\/ccache" clang "\$@"$/m);
});

test('other pod commands, a missing properties file or a missing script path pass straight through', () => {
  const other = run('repo update');
  assert.doesNotMatch(other.calls, /ccacheEnabled/); assert.equal(other.conf, 'sloppiness = modules\nmax_size = 5G\n');
  const none = run('install', { props: false });
  assert.equal(none.status, 0); assert.match(none.calls, /REAL install/); assert.doesNotMatch(none.calls, /ccacheEnabled/);
  const nojs = run('install', { withJs: false });
  assert.match(nojs.calls, /REAL install/); assert.doesNotMatch(nojs.calls, /ccacheEnabled/);
});
