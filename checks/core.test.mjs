// Core checks: pure, no browser, no network. Protected: do not loosen to pass (see AGENTS.md).
// Logic that fails silently here = the write guard (a page being tested must never be mutated), secret refusal in public input, exit codes.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { parseAllowPost, postAllowed, parseFlows, FlowError, flowVerdict, flowCountIssue, loadRunnerFlows } from '../runner/flows.mjs';
import { textGuard, checkUrl, exitCode } from '../bin/mobile-qa.mjs';
import { buildSwitches } from '../runner/app-env.mjs';
import { SLOTS, lockHolder, newestArtifacts, orphanedLocks, releaseTime, runJobs } from '../bin/app-qa-lib.mjs';
import { chooseIosLane } from '../bin/app-qa-pool.mjs';
import { clearOldReleases } from '../bin/store-ios.mjs';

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

test('app-qa slots: two calls at once never share a key, a run list or a release', () => {
  const workflow = (s) => readFileSync(new URL('../.github/workflows/' + s.workflow, import.meta.url), 'utf8');
  assert.equal(new Set(SLOTS.flatMap((s) => [s.workflow, s.secret, s.prefix])).size, SLOTS.length * 3);
  for (const a of SLOTS) for (const b of SLOTS) if (a !== b) assert.ok(!a.prefix.startsWith(b.prefix), a.prefix + ' reads as ' + b.prefix);
  const [first, second] = SLOTS.map(workflow);
  assert.match(second, /uses: \.\/\.github\/workflows\/app-qa\.yml/);
  assert.ok(second.includes('APP_QA_KEY: ${{ secrets.' + SLOTS[1].secret + ' }}'));
  assert.ok(!second.includes('secrets.APP_QA_KEY }}'));
  const used = new Set([...first.slice(first.indexOf('\nenv:')).matchAll(/inputs\.([a-z_]+)/g)].map((m) => m[1]));
  assert.ok(used.size >= 7);
  for (const i of used) assert.ok(second.includes(i + ': ${{ inputs.' + i + ' }}'), i + ' does not reach the jobs of the second slot');

  const now = Date.parse('2026-12-23T06:00:00Z');
  const at = (min) => new Date(now - min * 60000).toISOString();
  const releases = [{ tagName: 'app-qa-aq-1', name: '', publishedAt: at(40) }, { tagName: 'app-qa2-aq-2', name: '', publishedAt: at(50) }];
  assert.deepEqual(SLOTS.map((s) => lockHolder(releases, now, s.prefix)), ['app-qa-aq-1', 'app-qa2-aq-2']);
  assert.deepEqual(SLOTS.map((s) => orphanedLocks(releases, [], now, { prefix: s.prefix })), [['app-qa-aq-1'], ['app-qa2-aq-2']]);
  assert.deepEqual(orphanedLocks(releases, [{ displayTitle: 'aq-2', status: 'in_progress', createdAt: at(49) }], now, { prefix: SLOTS[1].prefix }), []);
  assert.deepEqual(runJobs({ jobs: [{ name: 'app / ios shard 0' }, { name: 'android light home' }] }).map((j) => j.name), ['ios shard 0', 'android light home']);

  for (const s of SLOTS) {
    const r = spawnSync(process.execPath, [fileURLToPath(new URL('../runner/app-fetch.mjs', import.meta.url))], { env: { ...process.env, ASSET_TAG: s.prefix + 'aq-1234', APP_QA_KEY: '' }, encoding: 'utf8' });
    assert.match(r.stderr, /APP_QA_KEY missing/, 'the runner refuses the release of ' + s.workflow);
  }
});

test('iOS lane: the free minutes Codemagic itself reports decide', async () => {
  const kit = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = mkdtempSync(join(tmpdir(), 'mobile-qa-pool-'));
  try {
    const lane = async (minutesLeft) => (await chooseIosLane({ configs: [{ index: 1, label: '#1' }], force: null, now: Date.parse('2026-12-23T06:00:00Z'), quota: 500, api: () => ({ listBuilds: async () => [], minutesLeft }) })).lane;
    assert.equal(await lane(async () => -161), 'github');
    assert.equal(await lane(async () => 300), 'codemagic');
    assert.equal(await lane(async () => { throw new Error('HTTP 500'); }), 'codemagic'); // no answer: the build times are counted
  } finally {
    rmSync(process.env.LOCALAPPDATA, { recursive: true, force: true });
    if (kit === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = kit;
  }
});

test('store build: only its own releases older than a day are cleared', () => {
  const now = Date.parse('2026-12-23T06:00:00Z');
  const at = (hours) => new Date(now - hours * 3600e3).toISOString();
  const gone = [];
  const gh = (args) => (args[1] === 'delete' ? gone.push(args[2]) : JSON.stringify([
    { tagName: 'store-1', publishedAt: at(30) }, { tagName: 'store-2', publishedAt: at(2) }, { tagName: 'app-qa-aq-1', publishedAt: at(30) }, { tagName: 'v1.0', publishedAt: at(3000) }]));
  clearOldReleases(gh, () => {}, now);
  assert.deepEqual(gone, ['store-1']);
});

test('simulator app: signed like Xcode does it, and flows start only on a simulator that reaches the network', () => {
  const text = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
  for (const p of ['.github/workflows/app-qa.yml', 'codemagic.yaml']) {
    assert.ok(!text(p).includes('CODE_SIGNING_ALLOWED=NO'), p + ': an unsigned app has no keychain');
    assert.match(text(p), /CODE_SIGN_IDENTITY=-/);
  }
  const seq = text('runner/app-ios-seq.sh');
  const check = seq.indexOf('runner/app-ios-net.sh');
  assert.ok(check > 0 && check < seq.indexOf('simctl install'), 'the network check comes before the app');
});

test('a release that is still being uploaded is not taken for an old one', () => {
  const now = Date.parse('2026-12-23T07:48:00Z');
  const at = (min) => new Date(now - min * 60000).toISOString();
  const draft = (min, tagName = 'app-qa-aq-9') => ({ tagName, name: '', publishedAt: '0001-01-01T00:00:00Z', createdAt: at(min) }); // as gh prints it
  assert.equal(releaseTime(draft(1)), now - 60000);
  assert.deepEqual(orphanedLocks([draft(1)], [], now), []);
  assert.deepEqual(orphanedLocks([draft(20)], [], now), ['app-qa-aq-9'], 'its call died during the upload');
  assert.equal(lockHolder([draft(2)], now), 'app-qa-aq-9');
  assert.equal(lockHolder([draft(2), { tagName: 'app-qa-aq-1', name: '', publishedAt: at(1), createdAt: at(4000) }], now), 'app-qa-aq-1', 'the first one published holds the slot');
  const gone = [];
  clearOldReleases((args) => (args[1] === 'delete' ? gone.push(args[2]) : JSON.stringify([draft(1, 'store-9')])), () => {}, now);
  assert.deepEqual(gone, []);
});

test('a re-run job leaves two results of one name: only the newest is read', () => {
  const list = [
    { id: 11, name: 'res-android-a', created_at: '2026-01-01T10:00:00Z' },
    { id: 12, name: 'res-ios-1', created_at: '2026-01-01T10:05:00Z' },
    { id: 19, name: 'res-android-a', created_at: '2026-01-01T10:30:00Z' },
  ];
  const ids = (l) => newestArtifacts(l).map((a) => a.id).sort();
  assert.deepEqual(ids(list), [12, 19]);
  assert.deepEqual(ids([...list].reverse()), [12, 19], 'the order of the list does not matter');
});

test('iOS flows: a simulator that was lost is tried again, a real failure of the app is not', () => {
  const seq = readFileSync(new URL('../runner/app-ios-seq.sh', import.meta.url), 'utf8').replace(/\r/g, '');
  const fn = seq.slice(seq.indexOf('infra_failure() {'), seq.indexOf('maestro_once() {'));
  const verdict = (rc, junit, logText = '') => {
    const dir = mkdtempSync(join(tmpdir(), 'mqa-infra-'));
    if (junit) writeFileSync(join(dir, 'junit.xml'), '<testsuites><failure>' + junit + '</failure></testsuites>');
    writeFileSync(join(dir, 'maestro.log'), logText);
    const r = spawnSync('bash', ['-c', fn + '\ninfra_failure ' + rc + ' .'], { cwd: dir, encoding: 'utf8' });
    rmSync(dir, { recursive: true, force: true });
    assert.equal(r.stderr, '');
    return r.status === 0;
  };
  assert.equal(verdict(1, 'Device became unreachable during setPermissions'), true);
  assert.equal(verdict(1, 'Assertion is false: id: home is visible'), false);
  assert.equal(verdict(1, '', 'iOS driver not ready in time'), true);
  assert.equal(verdict(1, '', 'Unknown flow file'), false);
  assert.equal(verdict(124, ''), true);
  assert.equal(verdict(0, ''), false);
});
