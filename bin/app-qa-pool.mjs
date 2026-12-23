// Claims bridge the gap between choosing a free account and its build appearing in the API.
import fs from 'node:fs';
import path from 'node:path';

import { CM_FINAL, codemagic, kitDir, sleep } from './app-qa-lib.mjs';

export const MONTHLY_MINUTES = 500; // Codemagic free personal plan
export const MIN_LEFT = 45; // a build may run 40 min (codemagic.yaml max_build_duration) plus rounding
export const STALE_MS = 4 * 3600e3; // a not-final build created longer ago than this is a ghost, not a queue
export const CLAIM_MS = 3 * 60e3;

export const monthStartMs = (now) => { const d = new Date(now); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1); };

// Count only the part of each build inside the UTC billing month.
export function usage(builds, now = Date.now()) {
  const monthStart = monthStartMs(now);
  let minutes = 0;
  let running = null;
  for (const b of builds || []) {
    const final = CM_FINAL.includes(b.status);
    if (!final && now - Date.parse(b.createdAt) <= STALE_MS) running ??= b;
    if (!b.startedAt) continue;
    const start = Math.max(Date.parse(b.startedAt), monthStart);
    const end = b.finishedAt ? Date.parse(b.finishedAt) : final ? start : now;
    if (end > start) minutes += Math.ceil((end - start) / 60000);
  }
  return { busy: !!running, running: running ? { index: running.index, status: running.status } : null, minutes };
}

/** "--ios-on" value to a force: null (auto), { lane: 'github' } or { lane: 'codemagic', account: n | null }. */
export function parseIosOn(v) {
  if (v == null) return null;
  if (v === 'github') return { lane: 'github' };
  const m = /^codemagic(?::(\d+))?$/.exec(v);
  if (!m) throw new Error('--ios-on must be codemagic, codemagic:<account number> or github');
  return { lane: 'codemagic', account: m[1] ? Number(m[1]) : null };
}

const left = (a) => a.quota - a.minutes;
/** "#1 busy (build 10 building), 123/500 min" */
export const describeAccount = (a) => a.label + ' ' + (a.error ? 'unreachable (' + a.error + ')' : (a.busy ? 'busy' + (a.running ? ' (build ' + a.running.index + ' ' + a.running.status + ')' : ' (claimed just now)') : 'idle') + ', ' + a.minutes + '/' + a.quota + ' min used');

export function pickLane(accounts, force = null, minLeft = MIN_LEFT) {
  const pool = accounts.map(describeAccount).join(' | ') || 'no Codemagic account configured';
  if (force?.lane === 'github') return { lane: 'github', why: '--ios-on github (pool: ' + pool + ')' };
  if (force) {
    // Forced Codemagic: the named account, else the best one even if it has to queue (the caller asked for Codemagic).
    const named = force.account ? accounts.find((a) => a.index === force.account) : null;
    if (force.account && !named) throw new Error('--ios-on codemagic:' + force.account + ' but that account is not configured');
    const best = named || [...accounts].sort((a, b) => Number(a.busy || !!a.error) - Number(b.busy || !!b.error) || left(b) - left(a) || a.index - b.index)[0];
    if (!best) throw new Error('--ios-on codemagic needs a Codemagic token and app id in ' + kitDir());
    return { lane: 'codemagic', account: best, why: '--ios-on ' + (force.account ? 'codemagic:' + force.account : 'codemagic') + ' picked ' + best.label + ' (pool: ' + pool + ')' };
  }
  const usable = accounts.filter((a) => !a.error && !a.busy && left(a) >= minLeft);
  if (usable.length) {
    const best = [...usable].sort((a, b) => left(b) - left(a) || a.index - b.index)[0];
    return { lane: 'codemagic', account: best, why: best.label + ' is idle with the most minutes left, ' + left(best) + ' (pool: ' + pool + ')' };
  }
  if (!accounts.length) return { lane: 'github', why: 'no Codemagic account configured' };
  const reasons = accounts.map((a) => a.label + (a.error ? ' unreachable' : a.busy ? ' busy' : ' only ' + left(a) + ' min left')).join(', ');
  return { lane: 'github', why: 'GitHub macOS shards instead of queueing: ' + reasons + ' (pool: ' + pool + ')' };
}

const claimFile = () => path.join(kitDir(), 'pool-claims.json');
export function readClaims(now = Date.now()) {
  try { return JSON.parse(fs.readFileSync(claimFile(), 'utf8')).filter((c) => now - Date.parse(c.at) < CLAIM_MS); } catch { return []; }
}
export function writeClaim(index, rid, now = Date.now()) {
  try {
    fs.mkdirSync(kitDir(), { recursive: true });
    fs.writeFileSync(claimFile(), JSON.stringify([...readClaims(now), { account: index, rid, at: new Date(now).toISOString() }]));
  } catch { /* the pick still stands; only the double-claim guard is lost */ }
}

// A crashed process can leave a stale lock. Simultaneous recovery can queue an extra build.
export async function withPoolLock(fn, { waitMs = 120000, staleMs = 120000, pollMs = 100 } = {}) {
  const file = path.join(kitDir(), 'pool.lock');
  let fd = null;
  try { fs.mkdirSync(kitDir(), { recursive: true }); } catch { /* unlocked */ }
  const t0 = Date.now();
  for (;;) {
    try { fd = fs.openSync(file, 'wx'); break; } catch (e) {
      if (e.code !== 'EEXIST') break;
      try { if (Date.now() - fs.statSync(file).mtimeMs > staleMs) { fs.rmSync(file, { force: true }); continue; } } catch { /* vanished: retry */ }
      if (Date.now() - t0 > waitMs) break;
      await sleep(pollMs);
    }
  }
  try { return await fn(); } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* closed */ } fs.rmSync(file, { force: true }); }
  }
}

// Selection and claim must stay under the same lock to prevent concurrent callers picking one account.
export async function chooseIosLane({ configs, force, log, rid = null, now = Date.now(), quota = Number(process.env.APP_QA_CM_MONTHLY_MINUTES) || MONTHLY_MINUTES, api = (c) => codemagic(c, log), lock = {} }) {
  const decide = async () => {
    const claims = readClaims(now);
    const accounts = await Promise.all(configs.map(async (c) => {
      const base = { index: c.index, label: c.label, quota: c.monthlyMinutes || quota };
      try {
        const [builds, left] = await Promise.all([api(c).listBuilds({ sinceMs: monthStartMs(now) }), api(c).minutesLeft().catch(() => null)]);
        const u = usage(builds, now);
        if (left !== null) u.minutes = base.quota - left; // Codemagic counts more than the build times add up to
        const claimed = claims.some((x) => x.account === c.index);
        return { ...base, ...u, busy: u.busy || claimed };
      } catch (e) { return { ...base, busy: false, running: null, minutes: 0, error: String(e.message).replace(/\s+/g, ' ').slice(0, 80) }; }
    }));
    const pick = pickLane(accounts, force);
    if (pick.account && rid) writeClaim(pick.account.index, rid, now);
    return { ...pick, conf: pick.account ? configs.find((c) => c.index === pick.account.index) : null };
  };
  return force?.lane === 'github' || !configs.length ? decide() : withPoolLock(decide, lock);
}
