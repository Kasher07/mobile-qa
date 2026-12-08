import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { badShardIds, describeGroups, flowTimeoutSeconds, iosGroupsInput, junitTimes, packShards, parseShardCount, readFlowTimes, recordFlowTimes, withFlowTimeouts } from '../bin/app-qa-shards.mjs';

const light = (...names) => names.map((flow) => ({ flow, pass: 'light' }));
const names = (groups) => groups.map((g) => g.map((s) => s.pass + ':' + s.flow));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'shards-'));

test('shard count: default 4, a whole number 1..20, anything else is refused', () => {
  assert.equal(parseShardCount(undefined), 4);
  assert.equal(parseShardCount(''), 4);
  assert.equal(parseShardCount('6'), 6);
  for (const bad of ['0', '21', '2.5', 'x', '-1']) assert.throws(() => parseShardCount(bad), /whole number from 1 to 20/);
});

test('without durations the flows are split evenly and keep their planned order inside a shard', () => {
  const g = packShards([...light('a', 'b', 'c', 'd', 'e', 'f', 'g'), { flow: 'a', pass: 'dark' }, { flow: 'b', pass: 'dark' }, { flow: 'c', pass: 'dark' }, { flow: 'd', pass: 'dark' }], 4);
  assert.equal(g.length, 4);
  assert.deepEqual(g.map((x) => x.length).sort(), [2, 3, 3, 3]);
  assert.equal(g.flat().length, 11); // every flow of both passes exactly once
  for (const grp of g) {
    const order = grp.map((s) => [...light('a', 'b', 'c', 'd', 'e', 'f', 'g')].findIndex((x) => x.flow === s.flow) + (s.pass === 'dark' ? 100 : 0));
    assert.deepEqual(order, [...order].sort((x, y) => x - y));
  }
});

test('with durations the shards are balanced by time, longest first', () => {
  const shards = light('a', 'b', 'c', 'd', 'e', 'f');
  const times = { 'light:a': 400, 'light:b': 300, 'light:c': 300, 'light:d': 200, 'light:e': 200, 'light:f': 200 };
  const g = packShards(shards, 3, times);
  const load = (grp) => grp.reduce((t, s) => t + times[s.pass + ':' + s.flow], 0);
  assert.deepEqual(g.map(load).sort(), [500, 500, 600]); // in planned order a,b,c | d,e,f the loads would be 1000 and 600
});

test('a flow without a known duration counts as the mean of the known ones; never more shards than flows', () => {
  const g = packShards(light('a', 'b', 'c'), 8, { 'light:a': 100, 'light:b': 300 });
  assert.equal(g.length, 3);
  assert.deepEqual(packShards([], 4), []);
  assert.deepEqual(names(packShards(light('a', 'b'), 1)), [['light:a', 'light:b']]);
});

test('the workflow input is one cell per shard holding the JSON text of its flows', () => {
  const groups = packShards([...light('a', 'b'), { flow: 'home', pass: 'widgets' }], 2);
  const input = iosGroupsInput(groups);
  assert.deepEqual(input.map((x) => x.id), ['1', '2']);
  assert.deepEqual(input.flatMap((x) => JSON.parse(x.shards)).map((s) => s.pass + ':' + s.flow).sort(), ['light:a', 'light:b', 'widgets:home']);
  assert.match(describeGroups([light('a', 'b'), [{ flow: 'a', pass: 'dark' }]]), /^1: a, b \| 2: dark a$/);
});

test('junitTimes reads the seconds of passed testcases only', () => {
  const xml = '<testsuite><testcase id="x" name="Flow A" time="12.5" status="SUCCESS"/><testcase name="Flow B" time="3"><failure>no</failure></testcase><testcase name="Flow C" time="4.25"></testcase></testsuite>';
  assert.deepEqual(junitTimes(xml), { 'Flow A': 12.5, 'Flow C': 4.25 });
});

test('durations are kept per platform and averaged with the run before; a failed or missing flow keeps its old time', () => {
  const dir = tmp();
  const file = path.join(dir, 'times.json');
  const result = (pass, flow, body) => { const d = path.join(dir, 'ios-' + pass + '-' + flow); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'junit.xml'), body); };
  const shards = [...light('a', 'b', 'c'), { flow: 'a', pass: 'dark' }];
  result('light', 'a', '<testcase name="a" time="100"/>');
  result('light', 'b', '<testcase name="b" time="50"><failure>x</failure></testcase>');
  result('dark', 'a', '<testcase name="a" time="80"/>');
  assert.equal(recordFlowTimes({ appId: 'x.y', platform: 'ios', outDir: dir, shards, file }), 2);
  assert.deepEqual(readFlowTimes('x.y', 'ios', file), { 'light:a': 100, 'dark:a': 80 });
  result('light', 'a', '<testcase name="a" time="200"/>');
  recordFlowTimes({ appId: 'x.y', platform: 'ios', outDir: dir, shards, file });
  assert.deepEqual(readFlowTimes('x.y', 'ios', file), { 'light:a': 150, 'dark:a': 80 });
  assert.deepEqual(readFlowTimes('x.y', 'android', file), {});
  assert.deepEqual(readFlowTimes('x.y', 'ios', path.join(dir, 'missing.json')), {});
  fs.rmSync(dir, { recursive: true, force: true });
});

test('flow timeout: 2.5 x the recorded time, never below 480 s, never above 1200 s, 480 s when unknown', () => {
  assert.equal(flowTimeoutSeconds(380.3), 951);
  assert.equal(flowTimeoutSeconds(96), 480); // 240 s is under the floor
  assert.equal(flowTimeoutSeconds(192), 480); // exactly the floor
  assert.equal(flowTimeoutSeconds(268.5), 671);
  assert.equal(flowTimeoutSeconds(900), 1200); // 2250 s is over the cap
  for (const none of [undefined, null, 0, -5, NaN, 'x']) assert.equal(flowTimeoutSeconds(none), 480);
  assert.equal(flowTimeoutSeconds(100, { floor: 60, cap: 200, factor: 1.5 }), 150);
});

test('withFlowTimeouts puts a timeout only on flows that need more than the floor; the widget step and unknown flows keep the default', () => {
  const groups = [[{ flow: '01', pass: 'light' }, { flow: '07', pass: 'light' }], [{ flow: '03', pass: 'dark' }, { flow: 'home', pass: 'widgets' }, { flow: 'new', pass: 'light' }]];
  const out = withFlowTimeouts(groups, { 'light:01': 380.3, 'light:07': 96, 'dark:03': 197.8, 'widgets:home': 900 });
  assert.deepEqual(out[0], [{ flow: '01', pass: 'light', timeout: 951 }, { flow: '07', pass: 'light' }]);
  assert.deepEqual(out[1], [{ flow: '03', pass: 'dark', timeout: 495 }, { flow: 'home', pass: 'widgets' }, { flow: 'new', pass: 'light' }]);
  assert.deepEqual(groups[0][0], { flow: '01', pass: 'light' }); // the input is not changed
  assert.deepEqual(JSON.parse(iosGroupsInput(out)[0].shards)[0], { flow: '01', pass: 'light', timeout: 951 });
});

test('badShardIds: the shards that hold a red or verdict-less flow', () => {
  const groups = [light('a', 'b'), light('c'), [{ flow: 'c', pass: 'dark' }]];
  const flows = [{ name: 'ios/light a', verdict: 'green' }, { name: 'ios/light b', verdict: 'red' }, { name: 'ios/light c', verdict: 'green' }, { name: 'ios/dark c', verdict: 'no verdict' }];
  assert.deepEqual(badShardIds(groups, flows), ['1', '3']);
  assert.deepEqual(badShardIds(groups, flows.map((f) => ({ ...f, verdict: 'green' }))), []);
  assert.deepEqual(badShardIds([], flows), []);
});
