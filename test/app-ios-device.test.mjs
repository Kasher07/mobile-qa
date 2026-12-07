import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { checkIosDevice, selectSimulator } from '../runner/app-ios-device.mjs';
import { iosGroupsInput } from '../bin/app-qa-shards.mjs';

const devices = {
  'com.apple.CoreSimulator.SimRuntime.iOS-26-9': [{ name: 'iPad mini (A17 Pro)', udid: 'older-pad' }],
  'com.apple.CoreSimulator.SimRuntime.tvOS-27-0': [{ name: 'iPad', udid: 'wrong-os' }],
  'com.apple.CoreSimulator.SimRuntime.iOS-26-10': [
    { name: 'iPhone Air', udid: 'air' },
    { name: 'iPhone 17 Pro', udid: 'phone' },
    { name: 'iPad Air', udid: 'unavailable', isAvailable: false },
    { name: 'iPad Pro 13-inch (M5)', udid: 'pad' },
  ],
};
const repo = new URL('../', import.meta.url);
test('defaults to the usual numbered iPhone and selects an available iPad from the newest iOS runtime', () => {
  assert.equal(selectSimulator(devices), 'phone');
  assert.equal(selectSimulator(devices, 'ipad'), 'pad');
  const onlyPhone = { 'com.apple.CoreSimulator.SimRuntime.iOS-26-10': [{ name: 'iPhone Air', udid: 'air' }] };
  assert.equal(selectSimulator(onlyPhone), 'air');
  assert.throws(() => selectSimulator(onlyPhone, 'ipad'), /no available ipad/);
  assert.equal(selectSimulator({ ...devices, ...onlyPhone }, 'ipad'), 'older-pad');
});

test('CLI rejects an unknown or missing family before app processing', () => {
  for (const value of [undefined, 'tablet', 'ipad; echo']) {
    assert.throws(() => checkIosDevice(value), /--ios-device/);
    const args = ['bin/app-qa.mjs', '--ios-device', ...(value ? [value] : [])];
    const result = spawnSync(process.execPath, args, { cwd: fileURLToPath(repo), encoding: 'utf8' });
    assert.equal(result.status, 2);
    assert.match(result.stdout, /--ios-device must be iphone or ipad/);
  }
});

test('all native boot paths share the selector and each iPad shard receives its family', () => {
  const flow = [{ flow: 'tabs', pass: 'light' }];
  assert.deepEqual(iosGroupsInput([flow, flow], 'ipad').map((group) => group.device), ['ipad', 'ipad']);
  for (const file of ['.github/workflows/app-qa.yml', 'codemagic.yaml', 'runner/app-ios.sh', 'runner/app-ios-seq.sh']) {
    assert.match(readFileSync(new URL(file, repo), 'utf8'), /simctl list devices available -j \| node runner\/app-ios-device\.mjs/);
  }
  assert.match(readFileSync(new URL('.github/workflows/app-qa.yml', repo), 'utf8'), /IOS_DEVICE: \$\{\{ matrix\.device \}\}/);
  assert.match(readFileSync(new URL('bin/app-qa.mjs', repo), 'utf8'), /cm\.start\(\{ IOS_DEVICE: opts\.iosDevice/);
});
