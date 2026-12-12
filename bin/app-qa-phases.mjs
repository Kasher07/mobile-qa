// app-qa phases: dispatch -> wait -> collect, the exit-code contract, the preflight and the infra-retry rule.
// Pure helpers (no network, no process.exit) so test/app-qa-phases.test.mjs can pin them; bin/app-qa.mjs wires them in.
//
// Exit codes: 0 pass, 1 a test (flow) failed, 2 infra / could not check (no verdict, bad prerequisite, error),
//             75 unavailable (the remote side cannot take the run at all: no GitHub login, repo or workflow unreachable,
//             no runner could be had). 75 is "try later", never a verdict on the app.
import fs from 'node:fs';
import path from 'node:path';

export const EXIT = Object.freeze({ PASS: 0, TEST_FAIL: 1, INFRA: 2, UNAVAILABLE: 75 });

/** The remote side is down or refuses us: exit 75, nothing was started (or what started was cancelled). */
export class UnavailableError extends Error {
  constructor(message) { super(message); this.name = 'UnavailableError'; }
}

/** Infra failures that are worth exactly one more try: DNS / connection resets and a hosted runner that was never given. */
export const RETRIABLE_INFRA_RE = /ENOTFOUND|EAI_AGAIN|ECONNRESET|ETIMEDOUT|could not resolve host|no such host|temporary failure in name resolution|not acquired by Runner|no runner|runner (?:is )?(?:missing|unavailable)|HTTP 50[234]/i;
export const isRetriableInfra = (err) => RETRIABLE_INFRA_RE.test(String((err && (err.stderr || err.message)) || err || ''));

/**
 * Runs fn; when it throws a retriable infra error, runs it once more (never twice). Anything else is thrown at once.
 * pause is injectable so the tests need no clock.
 */
export async function retryInfraOnce(fn, { log = () => {}, pause = () => new Promise((r) => setTimeout(r, 5000)), label = 'step', canRetry = () => true } = {}) {
  try { return await fn(); } catch (e) {
    if (!isRetriableInfra(e)) throw e;
    log(label + ': infra failure (' + String((e.stderr || e.message)).split('\n')[0].slice(0, 140) + '); retrying once');
    await pause();
    if (!(await canRetry())) { log(label + ': the first attempt did land; not repeated'); return undefined; } // e.g. a lost response after the remote took the request
    return fn();
  }
}

/**
 * Preflight before anything is packed, locked or dispatched. facts:
 *   plan        { ios: [{flow, pass}], android: [...] }  what would run
 *   maestroDir  folder holding <flow>.yaml
 *   remote      { ok: boolean, why?: string }  result of the GitHub reachability probe (token, repo, workflow enabled)
 *   needCodemagic  { wanted: boolean, have: boolean }  --ios-on codemagic without that account
 * Returns { ok, code, problems }: a missing flow file is an infra/prerequisite problem (2), an unreachable remote is 75.
 */
export function preflight({ plan, maestroDir, remote, needCodemagic, exists = (f) => fs.existsSync(f) }) {
  const problems = [];
  let code = EXIT.PASS;
  for (const [platform, shards] of Object.entries(plan || {})) {
    for (const s of shards) {
      if (s.pass === 'widgets') continue; // the widget step has no flow file of its own
      if (!exists(path.join(maestroDir, s.flow + '.yaml'))) { problems.push(platform + ': flow .maestro/' + s.flow + '.yaml is missing'); code = EXIT.INFRA; }
    }
  }
  if (needCodemagic?.wanted && !needCodemagic.have) { problems.push('the requested Codemagic account is not configured'); code = EXIT.INFRA; }
  if (remote && !remote.ok) { problems.push('remote unavailable: ' + (remote.why || 'unknown')); code = EXIT.UNAVAILABLE; }
  return { ok: problems.length === 0, code, problems };
}

/**
 * The store gate: a full run (no --flows / --changed / --widgets-only) must have a green verdict for EVERY Maestro flow in
 * .maestro/ (light) and every dark-default flow. Returns the entries that are not green: [] means the gate is open.
 * verdicts: [{ name: '<platform>/<pass> <flow>', verdict: 'green'|'red'|'no verdict' }]
 */
export function storeGateMissing({ flowNames, darkFlows = [], platforms, verdicts }) {
  const green = new Set(verdicts.filter((v) => v.verdict === 'green').map((v) => v.name));
  const bad = [];
  for (const p of platforms) {
    for (const f of flowNames) if (!green.has(p + '/light ' + f)) bad.push(p + '/light ' + f);
    for (const f of darkFlows) if (!green.has(p + '/dark ' + f)) bad.push(p + '/dark ' + f);
  }
  return bad;
}

/**
 * Final exit code. Every shard verdict is kept by the caller; this only folds them: red wins (1), then no-verdict (2),
 * then a store-gate hole (2: a flow that never ran is not a pass), else 0. An unavailable remote is 75 and beats nothing
 * that ran: if flows produced verdicts, those decide.
 */
export function finalExitCode({ red = 0, noVerdict = 0, gateMissing = 0, unavailable = false, ran = true }) {
  if (red) return EXIT.TEST_FAIL;
  if (unavailable && !ran) return EXIT.UNAVAILABLE;
  if (noVerdict || gateMissing) return EXIT.INFRA;
  return EXIT.PASS;
}

/** Exit code of a caught error: UnavailableError -> 75, anything else -> 2. */
export const exitCodeOfError = (e) => (e instanceof UnavailableError ? EXIT.UNAVAILABLE : EXIT.INFRA);

/** Phase ledger: how long dispatch, wait and collect took (the wait holds no local resource). */
export function phaseClock(now = () => Date.now()) {
  const done = {};
  let cur = null;
  let t0 = 0;
  return {
    start(name) { this.end(); cur = name; t0 = now(); },
    end() { if (cur) { done[cur] = (done[cur] || 0) + (now() - t0); cur = null; } },
    summary() { this.end(); return { ...done }; },
  };
}
