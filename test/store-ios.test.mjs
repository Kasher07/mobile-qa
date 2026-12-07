import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import { parse } from 'yaml';
import { codemagicMinutesLeft, parseArgs, pickCodemagicAccount } from '../bin/store-ios.mjs';

test('store-ios options: defaults, lanes and bad values', () => {
  const o = parseArgs(['--app', 'x']);
  assert.equal(o.lane, 'auto'); assert.equal(o.profile, 'production'); assert.equal(o.xcode, '27.1'); assert.equal(o.githubQueueMin, 15);
  assert.equal(parseArgs(['--app', 'x', '--lane', 'codemagic']).lane, 'codemagic');
  assert.throws(() => parseArgs([]), /--app/);
  assert.throws(() => parseArgs(['--app', 'x', '--lane', 'eas']), /--lane/);
  assert.throws(() => parseArgs(['--app', 'x', '--xcode', '27; rm']), /--xcode/);
  assert.throws(() => parseArgs(['--app', 'x', '--github-queue-min', '0']), /positive/);
  assert.equal(parseArgs(['--app', 'x']).platform, 'ios');
  assert.equal(parseArgs(['--app', 'x', '--platform', 'android']).platform, 'android');
  assert.throws(() => parseArgs(['--app', 'x', '--platform', 'web']), /--platform/);
  assert.throws(() => parseArgs(['--app', 'x', '--platform', 'android', '--lane', 'github']), /only on Codemagic/);
  assert.equal(parseArgs(['--app', 'x']).submit, true);
  assert.equal(parseArgs(['--app', 'x', '--no-submit']).submit, false);
  assert.throws(() => parseArgs(['--app', 'x', '--no-submit', '--lane', 'github']), /only on Codemagic/);
});

test('the Codemagic account with the most free minutes builds; one that cannot answer is skipped', async () => {
  const confs = [{ label: '#1' }, { label: '#2' }, { label: '#3' }];
  const mins = { '#1': 27, '#2': 500 };
  const pick = await pickCodemagicAccount(confs, async (c) => { if (c.label === '#3') throw new Error('HTTP 401'); return mins[c.label]; });
  assert.equal(pick.conf.label, '#2'); assert.equal(pick.left, 500);
  const unknown = await pickCodemagicAccount([{ label: '#1' }, { label: '#2' }], async (c) => (c.label === '#1' ? null : 12));
  assert.equal(unknown.conf.label, '#2');
  assert.equal((await pickCodemagicAccount([{ label: '#1' }], async () => null)).conf.label, '#1');
  assert.equal(await pickCodemagicAccount([], async () => 1), null);
});

test('codemagic.yaml: eas-store-android builds the .aab and hands back only the sealed file', () => {
  const y = parse(fs.readFileSync(new URL('../codemagic.yaml', import.meta.url), 'utf8'));
  const wf = y.workflows['eas-store-android'];
  assert.ok(wf, 'no eas-store-android workflow');
  assert.deepEqual(wf.artifacts, ['sealed/*.enc']);
  const all = wf.scripts.map((s) => s.script).join('\n');
  assert.match(all, /--platform android/);
  for (const w of ['eas-store-ios', 'eas-store-android']) assert.match(y.workflows[w].scripts.map((s) => s.script).join('\n'), /EAS_LOCAL_BUILD_WORKINGDIR="\$HOME\/eas-build"/, w + ' builds outside /tmp');
  assert.match(all, /app-seal\.mjs \/tmp\/store\/out store-android/);
  assert.doesNotMatch(all, /eas-cli@latest submit/);
  const ios = y.workflows['eas-store-ios'];
  assert.deepEqual(ios.artifacts, ['sealed/*.enc']);
  const iosAll = ios.scripts.map((s) => s.script).join('\n');
  assert.match(iosAll, /NO_SUBMIT:-\}" = 1 \]; then echo/);
  assert.match(iosAll, /NO_SUBMIT:-\}" = 1 \]; then RUNNER_TEMP=\/tmp\/store node runner\/app-seal\.mjs \/tmp\/store\/out store-ios/);
});

test('Codemagic minutes left come from the free M2 seconds of the period', () => {
  const user = { billing: { usage: { currentPeriod: { buildTime: { mac_mini_m2_free: 19588 } }, freeLimit: { buildTime: 30000 } } } };
  assert.equal(codemagicMinutesLeft(user), 173);
  assert.equal(codemagicMinutesLeft({}), null);
});
