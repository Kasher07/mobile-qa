import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { EXIT, UnavailableError, exitCodeOfError, finalExitCode, isRetriableInfra, phaseClock, preflight, retryInfraOnce, storeGateMissing } from '../bin/app-qa-phases.mjs';

const plan = { android: [{ flow: 'login', pass: 'light' }], ios: [{ flow: 'login', pass: 'light' }, { flow: 'home', pass: 'dark' }] };
const dir = path.join('app', '.maestro');
const has = (names) => (f) => names.includes(path.basename(f));

test('exit codes: 0 pass, 1 test fail, 2 infra, 75 unavailable', () => {
  assert.deepEqual({ ...EXIT }, { PASS: 0, TEST_FAIL: 1, INFRA: 2, UNAVAILABLE: 75 });
  assert.equal(finalExitCode({}), 0);
  assert.equal(finalExitCode({ red: 1, noVerdict: 2 }), 1);
  assert.equal(finalExitCode({ noVerdict: 1 }), 2);
  assert.equal(finalExitCode({ gateMissing: 1 }), 2);
});

test('fixture: one shard red keeps exit 1 and the other shards stay counted', () => {
  const verdicts = [{ name: 'android/light login', verdict: 'green' }, { name: 'ios/light login', verdict: 'red' }, { name: 'ios/dark home', verdict: 'green' }];
  assert.equal(finalExitCode({ red: verdicts.filter((v) => v.verdict === 'red').length }), 1);
  assert.equal(verdicts.filter((v) => v.verdict === 'green').length, 2);
});

test('fixture: runner unavailable (nothing ran) is 75, never a pass or a test failure', () => {
  assert.equal(finalExitCode({ unavailable: true, ran: false }), 75);
  assert.equal(exitCodeOfError(new UnavailableError('no runner')), 75);
  assert.equal(exitCodeOfError(new Error('boom')), 2);
  // a red flow that did run still reads as red
  assert.equal(finalExitCode({ unavailable: true, ran: true, red: 1 }), 1);
});

test('fixture: preflight fails before dispatch', () => {
  const missing = preflight({ plan, maestroDir: dir, remote: { ok: true }, exists: has(['login.yaml']) });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 2);
  assert.match(missing.problems.join('\n'), /ios: flow .maestro\/home.yaml is missing/);
  const down = preflight({ plan, maestroDir: dir, remote: { ok: false, why: 'gh not logged in' }, exists: () => true });
  assert.equal(down.code, 75);
  assert.match(down.problems[0], /remote unavailable: gh not logged in/);
  assert.deepEqual(preflight({ plan, maestroDir: dir, remote: { ok: true }, exists: () => true }), { ok: true, code: 0, problems: [] });
  assert.equal(preflight({ plan, maestroDir: dir, remote: { ok: true }, needCodemagic: { wanted: true, have: false }, exists: () => true }).code, 2);
  // the widget step needs no flow file
  assert.equal(preflight({ plan: { ios: [{ flow: 'home', pass: 'widgets' }] }, maestroDir: dir, remote: { ok: true }, exists: () => false }).ok, true);
});

test('retry: one retry for DNS / runner-missing, none for a test or an unknown error', async () => {
  for (const m of ['getaddrinfo ENOTFOUND api.github.com', 'could not resolve host: github.com', 'Job was not acquired by Runner', 'HTTP 502']) assert.ok(isRetriableInfra(new Error(m)), m);
  for (const m of ['flow login failed', 'HTTP 404', 'validation failed']) assert.ok(!isRetriableInfra(new Error(m)), m);
  let n = 0;
  const flaky = async () => { if (++n === 1) throw new Error('getaddrinfo ENOTFOUND api.github.com'); return 'ok'; };
  assert.equal(await retryInfraOnce(flaky, { pause: async () => {} }), 'ok');
  assert.equal(n, 2);
  let m = 0;
  await assert.rejects(retryInfraOnce(async () => { m++; throw new Error('EAI_AGAIN'); }, { pause: async () => {} }), /EAI_AGAIN/);
  assert.equal(m, 2, 'never a third try');
  let k = 0;
  await assert.rejects(retryInfraOnce(async () => { k++; throw new Error('flow failed'); }, { pause: async () => {} }), /flow failed/);
  assert.equal(k, 1);
});

test('store gate: every flow of .maestro (light) and every dark default must be green on every platform', () => {
  const flowNames = ['a', 'b'];
  const all = ['a', 'b'].map((f) => ({ name: 'android/light ' + f, verdict: 'green' })).concat([{ name: 'android/dark a', verdict: 'green' }]);
  assert.deepEqual(storeGateMissing({ flowNames, darkFlows: ['a'], platforms: ['android'], verdicts: all }), []);
  const hole = all.filter((v) => v.name !== 'android/light b');
  assert.deepEqual(storeGateMissing({ flowNames, darkFlows: ['a'], platforms: ['android'], verdicts: hole }), ['android/light b']);
  const red = all.map((v) => (v.name === 'android/dark a' ? { ...v, verdict: 'red' } : v));
  assert.deepEqual(storeGateMissing({ flowNames, darkFlows: ['a'], platforms: ['android'], verdicts: red }), ['android/dark a']);
  assert.equal(finalExitCode({ gateMissing: 1 }), 2);
});

test('fixture: cancel (outside cancel / signal) is no pass: no verdicts means exit 2', () => {
  assert.equal(finalExitCode({ noVerdict: 3 }), 2);
  assert.equal(exitCodeOfError(Object.assign(new Error('interrupted'), {})), 2);
});

test('phase clock sums dispatch, wait and collect separately', () => {
  let t = 0;
  const c = phaseClock(() => t);
  c.start('dispatch'); t = 10; c.start('wait'); t = 510; c.start('collect'); t = 530;
  assert.deepEqual(c.summary(), { dispatch: 10, wait: 500, collect: 20 });
});

test('retryInfraOnce: a dispatch that did land (lost response) is not repeated', async () => {
  let calls = 0;
  const out = await retryInfraOnce(async () => { calls++; throw Object.assign(new Error('x'), { stderr: 'HTTP 502 bad gateway' }); }, { pause: () => {}, canRetry: () => false });
  assert.equal(calls, 1);
  assert.equal(out, undefined);
  let n = 0;
  await retryInfraOnce(async () => { n++; if (n === 1) throw new Error('getaddrinfo ENOTFOUND api.github.com'); }, { pause: () => {}, canRetry: () => true });
  assert.equal(n, 2);
});
