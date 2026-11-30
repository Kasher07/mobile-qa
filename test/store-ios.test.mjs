import assert from 'node:assert/strict';
import { test } from 'node:test';
import { codemagicMinutesLeft, parseArgs } from '../bin/store-ios.mjs';

test('store-ios options: defaults, lanes and bad values', () => {
  const o = parseArgs(['--app', 'x']);
  assert.equal(o.lane, 'auto'); assert.equal(o.profile, 'production'); assert.equal(o.xcode, '27.1'); assert.equal(o.githubQueueMin, 15);
  assert.equal(parseArgs(['--app', 'x', '--lane', 'codemagic']).lane, 'codemagic');
  assert.throws(() => parseArgs([]), /--app/);
  assert.throws(() => parseArgs(['--app', 'x', '--lane', 'eas']), /--lane/);
  assert.throws(() => parseArgs(['--app', 'x', '--xcode', '27; rm']), /--xcode/);
  assert.throws(() => parseArgs(['--app', 'x', '--github-queue-min', '0']), /positive/);
});

test('Codemagic minutes left come from the free M2 seconds of the period', () => {
  const user = { billing: { usage: { currentPeriod: { buildTime: { mac_mini_m2_free: 19588 } }, freeLimit: { buildTime: 30000 } } } };
  assert.equal(codemagicMinutesLeft(user), 173);
  assert.equal(codemagicMinutesLeft({}), null);
});
