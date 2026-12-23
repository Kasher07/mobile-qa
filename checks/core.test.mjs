// Core checks: pure, no browser, no network. Protected: do not loosen to pass (see AGENTS.md).
// Logic that fails silently here = the write guard (a page being tested must never be mutated), secret refusal in public input, exit codes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseAllowPost, postAllowed, parseFlows, FlowError, flowVerdict, flowCountIssue, loadRunnerFlows } from '../runner/flows.mjs';
import { textGuard, checkUrl, exitCode } from '../bin/mobile-qa.mjs';
import { buildSwitches } from '../runner/app-env.mjs';

const doc = (steps, extra = {}) => ({ flows: [{ name: 'f', start: 'https://a.com/x', steps }], ...extra });
const bad = (steps, re, extra) => assert.throws(() => parseFlows(doc(steps, extra), {}), (e) => e instanceof FlowError && re.test(e.message), JSON.stringify(steps));

test('bad steps are refused with a reason', () => {
  bad([{}], /exactly one action/);
  bad([{ hover: '#a' }], /unknown action/);
  bad([{ tap: 'text=Save' }], /plain CSS/);
  bad([{ tap: '//div' }], /plain CSS/);
  bad([{ wait: { selector: '#a', state: 'maybe' } }], /state/);
  bad([{ expect: { selector: '#a', visible: true, count: 1 } }], /exactly one of/);
  bad([{ tap: '#a' }], /allowWrites/, { allowWrites: '   ' });
});

test('public mode refuses secret-looking and personal text', () => {
  for (const t of ['eyJhbGciOiJIUzI1NiJ9.abcdefghijk', 'me@example.com', '0123456789abcdef0123456789abcdef']) {
    assert.ok(textGuard(t), t + ' should be refused');
    assert.throws(() => parseFlows(doc([{ type: { selector: '#a', text: t } }]), { textGuard }), /secret|personal/);
  }
  for (const t of ['hello world', 'Save changes', '12345', 'order 66 for table 12 please']) assert.equal(textGuard(t), null, t);
});

test('public start URLs: local hosts and tokens are refused', () => {
  for (const u of ['http://localhost:3000/', 'http://192.168.1.5/', 'https://a.com/?token=1', 'https://user:pw@a.com/', 'ftp://a.com/']) assert.ok(checkUrl(u).why, u);
  assert.equal(checkUrl('https://example.com/a').href, 'https://example.com/a');
});

test('write-protected session (KITQA_NO_WRITES) refuses every way to opt out of the guard', () => {
  const nw = (d) => parseFlows(d, { textGuard, noWrites: true });
  assert.throws(() => nw(doc([{ key: 'Tab' }], { allowWrites: 'why not' })), /write-protected/);
  const r = nw(doc([{ key: 'Tab' }]));
  assert.equal(JSON.parse(r.wireJson).noWrites, true, 'the flag travels with the steps');
  assert.throws(() => loadRunnerFlows({ publicJson: JSON.stringify({ ...JSON.parse(r.wireJson), allowWrites: 'sneaky' }) }), /write-protected/);
  assert.throws(() => parseFlows(doc([{ key: 'Tab' }], { allowPost: ['/api/rpc'] }), { noWrites: true }), /write-protected/);
  assert.throws(() => parseFlows(doc([{ key: 'Tab' }], { allowPost: ['/api/rpc'], allowWrites: 'x' }), {}), /make no sense/);
});

test('allowPost: exact same-origin paths only, at most 5', () => {
  assert.deepEqual(parseAllowPost(['/api/x', '/api/x']), ['/api/x']);
  for (const p of ['api/x', '//evil.example/x', '/api/x?a=1', '/api/*', '/api/../x', '/api/x#y', '/a b', '', 'https://a.com/x', '/']) assert.throws(() => parseAllowPost([p]), /allowPost/, String(p));
  assert.throws(() => parseAllowPost(['/a', '/b', '/c', '/d', '/e', '/f']), /at most 5/);
  const allow = { origin: 'https://app.example.com', paths: ['/api/rpc'] };
  const m = (method, url) => postAllowed({ method, url }, allow);
  assert.equal(m('POST', 'https://app.example.com/api/rpc?x=1'), true);
  for (const [method, url] of [['POST', 'https://app.example.com/api/rpc/'], ['POST', 'https://app.example.com/api/RPC'], ['POST', 'https://other.example.com/api/rpc'], ['POST', 'http://app.example.com/api/rpc'], ['PUT', 'https://app.example.com/api/rpc'], ['DELETE', 'https://app.example.com/api/rpc'], ['POST', 'not a url']]) assert.equal(m(method, url), false, method + ' ' + url);
});

const step = (o) => ({ i: 1, do: 'tap', label: 'tap #a', ok: true, ms: 10, ...o });
const flow = (o = {}) => ({ name: 'f', start: 'https://a.com/', steps: [step()], probe: { overflowX: false, smallTapTargets: [] }, blocked: [], notes: [], guard: { active: true, how: 'x' }, ms: 1000, ...o });

test('verdict: a failed step, a broken guard or an overflow is an issue; blocked writes are only a note', () => {
  assert.deepEqual(flowVerdict(flow()).bad, []);
  assert.ok(flowVerdict(flow({ steps: [step({ ok: false, error: 'expectation not met' })] })).bad.some((b) => /expectation not met/.test(b)));
  assert.ok(flowVerdict(flow({ guard: { active: false } })).bad.some((b) => /write guard not active/.test(b)));
  assert.ok(flowVerdict(flow({ probe: { overflowX: true, scrollWidth: 900, innerWidth: 400, wide: ['div'] } })).bad.some((b) => /overflow/.test(b)));
  assert.ok(flowVerdict(flow({ steps: [] })).bad.some((b) => /no step ran/.test(b)));
  assert.deepEqual(flowVerdict(flow({ blocked: ['fetch POST'] })).bad, []);
});

test('flow count: fewer results than asked is an issue unless the runner said why', () => {
  assert.equal(flowCountIssue({ flows: [{}, {}] }, 2), null);
  assert.match(flowCountIssue({ flows: [{}] }, 2), /only 1 of 2/);
  const skipped = { platform: 'ios', flows: [], flowsSkipped: 'iOS write-protected' };
  assert.equal(flowCountIssue(skipped, 3, { noWrites: true }), null);
  assert.match(flowCountIssue({ ...skipped, platform: 'android' }, 3, { noWrites: true }), /only 0 of 3/);
});

test('exit code: 0 pass, 1 findings, 2 bad input or no verdict (never green by accident)', () => {
  assert.equal(typeof exitCode, 'function');
  assert.equal(exitCode({ results: [{}], failedRuns: 0, issues: 0, couldNotRun: 0 }), 0);
  assert.equal(exitCode({ results: [{}], failedRuns: 0, issues: 1, couldNotRun: 0 }), 1);
  assert.equal(exitCode({ results: [{}], failedRuns: 1, issues: 0, couldNotRun: 0 }), 2);
  assert.equal(exitCode({ results: [{}], failedRuns: 1, issues: 1, couldNotRun: 0 }), 1, 'a real issue is never hidden behind could-not-run');
  assert.equal(exitCode({ results: null }), 2);
});

test('build switches: only EXPO_USE_* of the release profile, its own value over an inherited one, never a line break', () => {
  const eas = (production) => ({ build: { base: { env: { EXPO_USE_A: '0', EXPO_USE_B: '1', EXPO_PUBLIC_KEY: 'x', PATH: '/tmp' } }, preview: { env: { EXPO_USE_C: '1' } }, production } });
  assert.deepEqual(buildSwitches(eas({ extends: 'base', env: { EXPO_USE_B: '2', EXPO_USE_D: '1\nPATH=/tmp' } })), { EXPO_USE_A: '0', EXPO_USE_B: '2' });
  assert.deepEqual(buildSwitches(eas(undefined)), { EXPO_USE_A: '0', EXPO_USE_B: '1' });
  assert.deepEqual(buildSwitches({ build: { production: { extends: 'production' } } }), {});
  assert.deepEqual(buildSwitches({}), {});
});
