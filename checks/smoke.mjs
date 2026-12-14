// Smoke: no deployment exists (dispatch-only workflows), so this is a quick REAL run of the CLI entry points, offline and read-only.
// MOBILE_QA_ACCOUNT names a non-existent account, so a regressed refusal fails at the token step instead of starting a run.
// It never dispatches a workflow and never touches GitHub. Protected: do not loosen to pass (see AGENTS.md).
import { spawnSync } from 'node:child_process';
import { writeFileSync, readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const run = (args, env = {}) => spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 20000, env: { ...process.env, MOBILE_QA_ACCOUNT: 'mq-smoke-no-such-account', ...env } });
const out = (r) => (r.stdout || '') + (r.stderr || '');
let failed = 0;
const check = (name, ok, detail) => {
  console.log((ok ? 'ok   ' : 'FAIL ') + name + (ok ? '' : ' :: ' + String(detail).slice(0, 300)));
  if (!ok) failed++;
};

const tmp = mkdtempSync(join(tmpdir(), 'mq-smoke-'));
try {
  let r = run(['bin/mobile-qa.mjs', 'http://localhost:3000/']);
  check('mobile-qa refuses a local URL, exit 2, names the reason', r.status === 2 && /refused .*local host/.test(out(r)), r.status + ' ' + out(r));

  r = run(['bin/mobile-qa.mjs', 'https://example.com/?token=abc123abc123abc123abc123']);
  check('mobile-qa refuses a secret-looking URL, exit 2', r.status === 2 && /refused/.test(out(r)), r.status + ' ' + out(r));

  r = run(['bin/mobile-qa.mjs', '--allow-writes', 'why']);
  check('--allow-writes without --steps is refused, exit 2', r.status === 2 && /needs --steps/.test(out(r)), r.status + ' ' + out(r));

  const bad = join(tmp, 'bad.json');
  writeFileSync(bad, '{nope');
  r = run(['bin/mobile-qa.mjs', 'https://example.com/', '--steps', bad]);
  check('a broken steps file is refused, exit 2', r.status === 2 && /not valid JSON/.test(out(r)), r.status + ' ' + out(r));

  const good = join(tmp, 'good.json');
  writeFileSync(good, JSON.stringify({ flows: [{ name: 'f', start: 'https://example.com/', steps: [{ tap: '#go' }, { shot: 'after' }] }] }));
  const { parseFlows } = await import(pathToFileURL(join(process.cwd(), 'runner/flows.mjs')).href);
  let parsed = null, perr = null;
  try { parsed = parseFlows(JSON.parse(readFileSync(good, 'utf8'))); } catch (e) { perr = e; }
  const f0 = parsed && (parsed.flows || parsed)[0];
  check('a valid steps file really parses (1 flow, 2 steps)', !perr && f0 && f0.name === 'f' && f0.steps.length === 2, perr ? perr.message : JSON.stringify(parsed).slice(0, 200));

  r = run(['bin/app-qa.mjs', '--no-such-option']);
  check('app-qa rejects an unknown option, exit 2', r.status === 2 && /unknown option/.test(out(r)), r.status + ' ' + out(r));
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
if (failed) {
  console.error('smoke: ' + failed + ' check(s) failed');
  process.exit(1);
}
console.log('smoke: all checks passed');
