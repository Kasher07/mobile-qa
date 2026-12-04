import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parse } from 'yaml';

// A workflow that does not parse breaks every call (GitHub answers 422): check before any push.
for (const f of fs.readdirSync(new URL('../.github/workflows/', import.meta.url))) {
  test('workflow parses: ' + f, () => {
    const wf = parse(fs.readFileSync(new URL('../.github/workflows/' + f, import.meta.url), 'utf8'));
    assert.ok(wf && wf.jobs, 'no jobs in ' + f);
    for (const [name, job] of Object.entries(wf.jobs)) {
      for (const s of job.steps || []) for (const u of [s.uses].filter(Boolean)) {
        if (!u.startsWith('./')) assert.match(u, /@[0-9a-f]{40}$/, f + ' ' + name + ': ' + u + ' is not pinned to a commit SHA');
      }
    }
  });
}

test('mobile-qa.yml keeps its dispatch inputs', () => {
  const wf = parse(fs.readFileSync(new URL('../.github/workflows/mobile-qa.yml', import.meta.url), 'utf8'));
  const inputs = wf.on.workflow_dispatch.inputs;
  for (const k of ['urls', 'platforms', 'request_id', 'max_segments', 'ios_device', 'ios_runner', 'ios_mode', 'test_fault', 'private_job', 'flows']) assert.ok(inputs[k], 'missing input ' + k);
  assert.ok(Object.keys(inputs).length <= 10, 'GitHub allows at most 10 dispatch inputs');
});

test('app-qa.yml: ten dispatch inputs at most; the iOS shards come from ios_groups and the seal is named per shard', () => {
  const text = fs.readFileSync(new URL('../.github/workflows/app-qa.yml', import.meta.url), 'utf8');
  const wf = parse(text);
  const inputs = wf.on.workflow_dispatch.inputs;
  assert.ok(Object.keys(inputs).length <= 10, 'GitHub allows at most 10 dispatch inputs');
  for (const k of ['request_id', 'asset_tag', 'platforms', 'app_id', 'shards', 'ios_groups', 'reuse']) assert.ok(inputs[k], 'missing input ' + k);
  const ios = wf.jobs['ios-flow'];
  assert.match(ios.strategy.matrix.include, /inputs\.ios_groups/);
  assert.match(ios.env.SHARDS, /matrix\.shards/);
  assert.ok(ios.steps.some((s) => /app-seal\.mjs out "ios-shard-/.test(s.run || '')));
  assert.ok(ios.steps.some((s) => /res-ios-shard-/.test(s.with?.name || '')));
});

// A compile cache holds the app's compiled code. The repo is public, so it may be stored only as ONE sealed file
// (sealed-cache/*.enc, made by runner/app-cache.mjs with APP_QA_CACHE_KEY); never as the cache directory itself.
export const SEALED_CACHE = /^sealed-cache\/[a-z0-9-]+\.enc$/;
export const PUBLIC_CACHE_PATHS = new Set(['~/.npm', '~/maestro-cache', '~/.gradle/caches/modules-2', '~/.gradle/wrapper', '~/Library/Caches/CocoaPods']);
test('app-qa.yml: the repo is public and the app private, so a cache holds only public downloads or one sealed file', () => {
  const wf = parse(fs.readFileSync(new URL('../.github/workflows/app-qa.yml', import.meta.url), 'utf8'));
  let caches = 0; let sealed = 0;
  for (const job of Object.values(wf.jobs)) {
    for (const s of job.steps || []) {
      if (!/^actions\/cache@/.test(s.uses || '')) continue;
      caches++;
      for (const p of String(s.with.path).split('\n').map((x) => x.trim()).filter(Boolean)) {
        if (SEALED_CACHE.test(p)) { sealed++; continue; }
        assert.ok(PUBLIC_CACHE_PATHS.has(p), 'cache path ' + p + ' may hold the app\'s own code or output (only sealed-cache/<name>.enc is allowed for a compile cache)');
      }
    }
  }
  assert.ok(caches >= 7);
  assert.equal(sealed, 2, 'one sealed compile cache per native build job');
});

test('app-qa.yml: every sealed compile cache is opened and sealed with APP_QA_CACHE_KEY, saved only after a green build, never with the per-call key', () => {
  const wf = parse(fs.readFileSync(new URL('../.github/workflows/app-qa.yml', import.meta.url), 'utf8'));
  for (const jobName of ['ios-app', 'android-app']) {
    const steps = wf.jobs[jobName].steps;
    const idx = (re) => steps.findIndex((s) => re.test(s.run || ''));
    const open = idx(/app-cache\.mjs open sealed-cache\//);
    const build = steps.findIndex((s) => /xcodebuild|gradlew/.test(s.run || ''));
    const seal = idx(/app-cache\.mjs seal sealed-cache\//);
    const cacheStep = steps.findIndex((s) => /^actions\/cache@/.test(s.uses || '') && SEALED_CACHE.test(String(s.with.path)));
    assert.ok(cacheStep >= 0 && cacheStep < open && open < build && build < seal, jobName + ': restore, open, build, seal in this order');
    for (const i of [open, seal]) {
      assert.match(steps[i].env.APP_QA_CACHE_KEY, /secrets\.APP_QA_CACHE_KEY/);
      assert.ok(!steps[i].env.APP_QA_KEY, 'the cache steps never get the per-call key');
    }
    // No `if: always()` or failure() on the seal step: a cache is saved only when everything before it passed.
    assert.ok(!/always\(\)|failure\(\)/.test(String(steps[seal].if || '')));
    // The cache restore key has a per-run part (caches are immutable) and a fallback prefix for a changed dependency.
    const c = steps[cacheStep].with;
    assert.match(c.key, /github\.run_id/);
    assert.ok(String(c['restore-keys']).split('\n').filter(Boolean).length >= 2);
  }
});

test('app-qa.yml: iOS switches the pods to ccache after prebuild and before pod install; Android builds with the Gradle build cache', () => {
  const wf = parse(fs.readFileSync(new URL('../.github/workflows/app-qa.yml', import.meta.url), 'utf8'));
  const native = wf.jobs['ios-app'].steps.find((s) => /pod install/.test(s.run || '')).run;
  assert.ok(native.indexOf('expo prebuild') < native.indexOf('app-cache.mjs props') && native.indexOf('app-cache.mjs props') < native.indexOf('pod install'));
  const gradle = wf.jobs['android-app'].steps.find((s) => /gradlew/.test(s.run || '')).run;
  assert.match(gradle, /--build-cache/);
  assert.match(gradle, /CMAKE_CXX_COMPILER_LAUNCHER=ccache/);
  assert.ok(wf.jobs['android-app'].steps.some((s) => /echo "CCACHE_DIR=\$HOME\/\.ccache-app"/.test(s.run || '')), 'android: the ccache dir is in $HOME, outside the checkout');
  // Xcode starts the compiler wrappers without the job's environment: iOS settings go into React Native's ccache.conf.
  const open = wf.jobs['ios-app'].steps.find((s) => /app-cache\.mjs open/.test(s.run || '')).run;
  assert.match(open, /app-cache\.mjs conf "\$RN_CONF" "cache_dir=\$HOME\/\.ccache-app"/);
  assert.match(open, /CCACHE_CONFIGPATH=\$RN_CONF/);
  assert.match(open, /app-cache\.mjs wrap "\$RN_XCODE" "\$\(command -v ccache\)"/);
});

test('eas-store-ios.yml: its only cache is the sealed compile cache, opened and sealed with APP_QA_CACHE_KEY around the build', () => {
  const wf = parse(fs.readFileSync(new URL('../.github/workflows/eas-store-ios.yml', import.meta.url), 'utf8'));
  const steps = wf.jobs.build.steps;
  const caches = steps.filter((s) => /^actions\/cache@/.test(s.uses || ''));
  assert.equal(caches.length, 1);
  assert.match(String(caches[0].with.path), SEALED_CACHE);
  const at = (re) => steps.findIndex((s) => re.test(s.run || ''));
  const open = at(/app-cache\.mjs open sealed-cache\//); const build = at(/eas-cli@latest build/); const seal = at(/app-cache\.mjs seal sealed-cache\//); const submit = at(/eas-cli@latest submit/);
  assert.ok(open >= 0 && open < build && build < seal && seal < submit);
  for (const i of [open, seal]) { assert.match(steps[i].env.APP_QA_CACHE_KEY, /secrets\.APP_QA_CACHE_KEY/); assert.ok(!steps[i].env.APP_QA_KEY); }
  assert.ok(!/always\(\)|failure\(\)/.test(String(steps[seal].if || '')));
  assert.match(steps[open].run, /runner\/pod-ccache\.sh/);
});

test('app-qa.yml: the npm cache is keyed by the lockfile hash (an exact hit saves nothing) and restored after the app is unpacked; an unchanged compile cache is not saved again', () => {
  const wf = parse(fs.readFileSync(new URL('../.github/workflows/app-qa.yml', import.meta.url), 'utf8'));
  for (const [name, job] of Object.entries(wf.jobs)) {
    const idx = job.steps.findIndex((s) => /^actions\/cache@/.test(s.uses || '') && s.with.path === '~/.npm');
    if (idx < 0) continue;
    assert.ok(!/run_id/.test(job.steps[idx].with.key), name + ': a npm key per run stores ~0.9 GB per run');
    assert.match(job.steps[idx].with.key, /hashFiles\('app\/package-lock\.json'\)/);
    const fetch = job.steps.findIndex((s) => /app-fetch\.mjs/.test(s.run || ''));
    assert.ok(fetch >= 0 && fetch < idx, name + ': the lockfile exists only after the app is unpacked');
  }
  for (const name of ['ios-app', 'android-app']) {
    const steps = wf.jobs[name].steps;
    const snap = steps.findIndex((s) => /app-cache\.mjs snap /.test(s.run || ''));
    const open = steps.findIndex((s) => /app-cache\.mjs open /.test(s.run || ''));
    const seal = steps.findIndex((s) => /app-cache\.mjs seal /.test(s.run || ''));
    assert.ok(open >= 0 && snap >= 0 && seal > snap, name + ': snapshot of the opened cache, compared at seal time');
    assert.match(steps[seal].env.APP_CACHE_SNAPSHOT, /cache\.snap$/);
    assert.match(steps[snap].run, /snap [^\n]*\|\| true/);
  }
});
