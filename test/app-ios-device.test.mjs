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

test('a foldable iPhone of the newest runtime is passed over for a plain phone, and used only when nothing else exists', () => {
  const runtime27 = { name: 'iPhone Duo', udid: 'duo' };
  const both = {
    'com.apple.CoreSimulator.SimRuntime.iOS-27-2': [runtime27, { name: 'iPhone 18 Pro Max', udid: 'max' }],
    'com.apple.CoreSimulator.SimRuntime.iOS-26-5': [{ name: 'iPhone 17 Pro', udid: 'old-phone' }],
  };
  assert.equal(selectSimulator(both), 'max');
  assert.equal(selectSimulator({ 'com.apple.CoreSimulator.SimRuntime.iOS-27-2': [runtime27], 'com.apple.CoreSimulator.SimRuntime.iOS-26-5': both['com.apple.CoreSimulator.SimRuntime.iOS-26-5'] }), 'old-phone');
  assert.equal(selectSimulator({ 'com.apple.CoreSimulator.SimRuntime.iOS-27-2': [runtime27] }), 'duo');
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
