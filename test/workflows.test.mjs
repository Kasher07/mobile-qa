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

test('app-qa.yml: the repo is public and the app private, so a cache holds only public downloads', () => {
  const wf = parse(fs.readFileSync(new URL('../.github/workflows/app-qa.yml', import.meta.url), 'utf8'));
  const allowed = new Set(['~/.npm', '~/maestro-cache', '~/.gradle/caches/modules-2', '~/.gradle/wrapper', '~/Library/Caches/CocoaPods']);
  let caches = 0;
  for (const job of Object.values(wf.jobs)) {
    for (const s of job.steps || []) {
      if (!/^actions\/cache@/.test(s.uses || '')) continue;
      caches++;
      for (const p of String(s.with.path).split('\n').map((x) => x.trim()).filter(Boolean)) assert.ok(allowed.has(p), 'cache path ' + p + ' may hold the app\'s own code or output');
    }
  }
  assert.ok(caches >= 5);
});
