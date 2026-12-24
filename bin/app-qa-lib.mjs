import { execFileSync } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
export const makeLog = (prefix, sink) => (s) => { const line = '[' + prefix + ' +' + Math.round((Date.now() - t0) / 1000) + 's] ' + s; console.log(line); if (sink) { try { fs.appendFileSync(sink, line + '\n'); } catch { /* folder gone */ } } };

/** IV(12) | tag(16) | ciphertext, AES-256-GCM. */
export function seal(key, buf) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([c.update(buf), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), enc]);
}
export function open(key, blob) {
  const d = createDecipheriv('aes-256-gcm', key, blob.subarray(0, 12), { authTagLength: 16 });
  d.setAuthTag(blob.subarray(12, 28));
  return Buffer.concat([d.update(blob.subarray(28)), d.final()]);
}

// Windows' bsdtar packs and reads zips; Git's GNU tar writes the Vietnamese folder names Maestro uses.
const gitTar = process.platform === 'win32' ? [path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'usr', 'bin', 'tar.exe')].find((f) => fs.existsSync(f)) : null;
export const unpackTar = gitTar || 'tar';
// Git's tar looks up gzip on PATH, which can omit Git's tools in detached Windows processes.
export const unpackEnv = (() => {
  if (!gitTar) return process.env;
  const key = Object.keys(process.env).find((k) => k.toLowerCase() === 'path') || 'PATH';
  return { ...process.env, [key]: path.dirname(gitTar) + path.delimiter + (process.env[key] || '') };
})();
export const tarBin = process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';

export function openArtifacts({ outDir, key, work, onApp, log }) {
  for (const name of fs.existsSync(outDir) ? fs.readdirSync(outDir) : []) {
    const dir = path.join(outDir, name);
    const m = /^(app|build|res)-(.+)$/.exec(name);
    if (!m || !fs.statSync(dir).isDirectory()) continue;
    const sealed = fs.readdirSync(dir).find((f) => f.endsWith('.enc'));
    try {
      if (sealed) {
        const plain = open(key, fs.readFileSync(path.join(dir, sealed)));
        if (m[1] === 'app') {
          const tgz = path.join(work, 'app-' + m[2] + '.tgz');
          fs.writeFileSync(tgz, plain);
          onApp?.(m[2], tgz);
        } else {
          // GNU tar interprets a Windows drive prefix as a remote host.
          const target = m[1] === 'res' && /^ios-shard-\d+$/.test(m[2]) ? outDir : path.join(outDir, m[2]);
          fs.mkdirSync(target, { recursive: true });
          fs.writeFileSync(path.join(target, 'r.tgz'), plain);
          execFileSync(unpackTar, ['-xzf', 'r.tgz'], { cwd: target, env: unpackEnv, stdio: ['ignore', 'pipe', 'pipe'] });
          fs.rmSync(path.join(target, 'r.tgz'));
        }
      }
    } catch (e) {
      log(name + ': could not open (' + String(e.stderr || e.message).split('\n')[0].slice(0, 160) + ')');
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// gh merges downloads into existing folders. Stale JUnit files can give a failed build another run's verdict.
export function clearStaleResults(outDir) {
  const owned = /^(?:(?:android|ios)(?:-(?:light|dark|widgets)-.+)?|(?:app|build|res)-.+|timings\.txt|failed\.log|job-logs|ios-background\.log)$/;
  const removed = [];
  for (const name of fs.existsSync(outDir) ? fs.readdirSync(outDir) : []) {
    if (!owned.test(name)) continue;
    fs.rmSync(path.join(outDir, name), { recursive: true, force: true });
    removed.push(name);
  }
  return removed;
}

// GitHub also reports timeouts as cancellations. Timed-out jobs can still contain valid flow results.
export const TIMEOUT_JOB_MIN = 29;
/** Jobs of a finished run that hit their timeout: conclusion timed_out, or "cancelled" after running at least TIMEOUT_JOB_MIN minutes (the shortest timeout-minutes in the workflow is 30). */
export function timedOutJobs(view) {
  return (view?.jobs || []).filter((j) => j.conclusion === 'timed_out'
    || (j.conclusion === 'cancelled' && j.startedAt && j.completedAt && (Date.parse(j.completedAt) - Date.parse(j.startedAt)) / 60000 >= TIMEOUT_JOB_MIN));
}
export function cancelledFromOutside(view) {
  if (!view || view.status !== 'completed' || view.conclusion !== 'cancelled') return null;
  const jobs = (view.jobs || []).filter((j) => j.conclusion !== 'skipped');
  if (timedOutJobs(view).length) return null;
  if (jobs.some((j) => j.conclusion && !['success', 'cancelled'].includes(j.conclusion))) return null;
  return 'the GitHub run was cancelled from outside this call (not by a timeout or a failing job); no flow ran to a verdict';
}

// The caller's hard timeout prevents cleanup, so leave time to cancel the run and release the lock.
export function callDeadline(startedMs, maxMin) {
  const n = Number(maxMin);
  return Number.isFinite(n) && n > 0 ? startedMs + n * 60000 : Infinity;
}


/** The annotation text GitHub puts on a job it could not give a runner. */
export const NOT_ACQUIRED_RE = /not acquired by Runner|even after multiple attempts/i;

const ranNoStep = (j) => !(j.steps || []).some((s) => s.startedAt && !String(s.startedAt).startsWith('0001'));

// Only the allocation annotation distinguishes runner starvation from a manual cancellation before startup.
export function unacquiredJobs(view, messages = {}) {
  return (view?.jobs || []).filter((j) => j.conclusion === 'cancelled' && ranNoStep(j) && (messages[j.databaseId] || []).some((m) => NOT_ACQUIRED_RE.test(String(m))));
}

export const neverStartedJobs = (view) => (view?.jobs || []).filter((j) => j.conclusion === 'cancelled' && ranNoStep(j));

// Runner starvation leaves the app untested, so retries share a bounded queue budget.
export function rerunDecision({ unacquired, reruns, maxReruns = 3, elapsedMin, budgetMin = 100 }) {
  if (!unacquired) return { rerun: false, why: '' };
  if (reruns >= maxReruns) return { rerun: false, why: 'no runner after ' + reruns + ' re-run' + (reruns === 1 ? '' : 's') + ' (limit ' + maxReruns + ')' };
  if (elapsedMin >= budgetMin) return { rerun: false, why: 'no runner within the waiting budget of ' + budgetMin + ' min' };
  return { rerun: true, why: 're-run ' + (reruns + 1) + '/' + maxReruns };
}

export function noteQueued(seen, jobs, nowMs, afterMin = 5) {
  const queued = new Set();
  for (const j of jobs || []) if (j.status === 'queued' && !j.conclusion) queued.add(j.name);
  for (const n of [...seen.keys()]) if (!queued.has(n)) seen.delete(n);
  const out = [];
  for (const n of queued) {
    if (!seen.has(n)) seen.set(n, nowMs);
    const min = Math.floor((nowMs - seen.get(n)) / 60000);
    if (min >= afterMin) out.push({ name: n, min });
  }
  return out;
}

// A successful shard job can still contain failed or missing flow results.
export function evidenceJobs(jobs, extraNames = []) {
  const extra = new Set(extraNames);
  return (jobs || []).filter((j) => j.conclusion !== 'skipped' && ((j.conclusion && j.conclusion !== 'success') || extra.has(j.name)));
}

/** Logs one line per flow and returns true when every flow of the platform passed. */
export function summarize(args) { return summarizeFlows(args).ok; }

// Missing JUnit output leaves the flow undecided even when its shard succeeds.
export function summarizeFlows({ outDir, platform, shards, log }) {
  const flows = [];
  let ok = shards.length > 0;
  let checked = false;
  for (const sh of shards) {
    const dir = path.join(outDir, platform + '-' + sh.pass + '-' + sh.flow);
    const ck = path.join(dir, 'checks.txt');
    if (!checked && fs.existsSync(ck)) { log(platform + ' checks:\n' + fs.readFileSync(ck, 'utf8').trim()); checked = true; }
    const j = path.join(dir, 'junit.xml');
    const key = platform + '/' + sh.pass + ' ' + sh.flow;
    if (!fs.existsSync(j)) {
      log(key + ': no results');
      if (fs.existsSync(path.join(dir, 'not-run'))) log(key + ': not run (the shard deadline was reached first)');
      ok = false; flows.push({ name: key, verdict: 'no verdict' }); continue;
    }
    let flowRed = false;
    const cases = [...fs.readFileSync(j, 'utf8').matchAll(/<testcase[^>]*name="([^"]+)"[^>]*?(\/>|>([\s\S]*?)<\/testcase>)/g)];
    if (!cases.length) { ok = false; flows.push({ name: key, verdict: 'no verdict' }); continue; }
    for (const c of cases) {
      const failed = /<failure/.test(c[3] || '');
      if (failed) flowRed = true;
      // A best-effort step that could not be done (the widget step's lock screen, Tinted) is skipped, not failed.
      const skipped = !failed && /<skipped/.test(c[3] || '');
      if (failed) ok = false;
      log(platform + '/' + sh.pass + ': ' + (failed ? 'FAIL ' : skipped ? 'skip ' : 'ok   ') + c[1] + (failed || skipped ? ' - ' + ((c[3].match(/<(?:failure|skipped)[^>]*>([^<]{0,300})/) || c[3].match(/message="([^"]*)"/))?.[1] || '').trim() : ''));
    }
    flows.push({ name: key, verdict: flowRed ? 'red' : 'green' });
  }
  return { ok, red: flows.filter((f) => f.verdict === 'red').length, noVerdict: flows.filter((f) => f.verdict === 'no verdict').length || (shards.length ? 0 : 1), flows };
}

// ---- Codemagic (free personal plan: 500 macOS M2 minutes a month, one build at a time)
export const kitDir = () => path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), '.cache'), 'kit-app-qa');
// Compile caches span runs and need a persistent key separate from the per-run artifact key.
export function cacheKeyHex(dir = kitDir()) {
  const f = path.join(dir, 'app-qa-cache.key');
  try { const k = fs.readFileSync(f, 'utf8').trim(); if (/^[0-9a-f]{64}$/.test(k)) return k; } catch { /* first use */ }
  const k = randomBytes(32).toString('hex');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(f, k + '\n', { mode: 0o600 });
  return k;
}
/** Build states Codemagic never leaves; everything else (queued, preparing, fetching, building, ...) is still going. */
export const CM_FINAL = ['finished', 'failed', 'canceled', 'timeout', 'skipped', 'warning'];
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const readToken = (f) => { try { return fs.readFileSync(f, 'utf8').trim(); } catch { return ''; } };
// The environment token belongs to the first configured app only.
export function codemagicConfigs() {
  const dir = kitDir();
  // monthlyMinutes in the json (optional) overrides the plan size of that account (500 on the free personal plan).
  const entry = (index, token, conf) => (token && conf?.appId ? { index, label: '#' + index, token, appId: conf.appId, workflowId: conf.workflowId || 'app-qa-ios', ...(Number(conf.monthlyMinutes) > 0 ? { monthlyMinutes: Number(conf.monthlyMinutes) } : {}) } : null);
  if (process.env.CODEMAGIC_TOKEN) return [entry(1, process.env.CODEMAGIC_TOKEN, readJson(path.join(dir, 'codemagic.json')))].filter(Boolean);
  const out = [entry(1, readToken(path.join(dir, 'codemagic.token')), readJson(path.join(dir, 'codemagic.json')))];
  let names = [];
  try { names = fs.readdirSync(dir); } catch { /* no kit folder yet */ }
  for (const n of names.map((f) => /^codemagic-(\d+)\.json$/.exec(f)?.[1]).filter(Boolean).map(Number).filter((n) => n >= 2).sort((a, b) => a - b)) {
    out.push(entry(n, readToken(path.join(dir, 'codemagic-' + n + '.token')), readJson(path.join(dir, 'codemagic-' + n + '.json'))));
  }
  return out.filter(Boolean);
}
// Unlabelled state belongs to account one. Switching accounts hides the build behind a 404.
export function accountForBuild(confs, st) {
  const conf = st.cmAppId ? confs.find((c) => c.appId === st.cmAppId) : st.cmAccount ? confs.find((c) => c.index === st.cmAccount) : confs[0];
  if (!conf) throw new Error('the Codemagic account of this build (#' + (st.cmAccount ?? '?') + ', app ' + (st.cmAppId ?? '?') + ') is not configured on this machine: build ' + st.buildId + ' keeps running there, read its result in Codemagic');
  return conf;
}
/** Free Codemagic minutes left this period, from GET /user (billing.usage, seconds); null when the answer has no usage. */
export function codemagicMinutesLeft(user) {
  const u = user?.billing?.usage;
  const used = u?.currentPeriod?.buildTime?.mac_mini_m2_free;
  const limit = u?.freeLimit?.buildTime;
  if (!Number.isFinite(used) || !Number.isFinite(limit)) return null;
  return Math.floor((limit - used) / 60);
}
export function codemagic(cm, log) {
  const api = async (method, url, body) => {
    const r = await fetch('https://api.codemagic.io' + url, { method, headers: { 'x-auth-token': cm.token, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    if (!r.ok) {
      const e = new Error('Codemagic ' + method + ' ' + url + ': HTTP ' + r.status + ' ' + (await r.text()).slice(0, 200));
      e.status = r.status;
      throw e;
    }
    return r.json();
  };
  return {
    api,
    // Codemagic applies minute and concurrency limits across all apps on an account.
    async listBuilds({ sinceMs = 0, limit = 50, maxPages = 10, onlyThisApp = false } = {}) {
      const out = [];
      for (let page = 0; page < maxPages; page++) {
        const { builds = [] } = await api('GET', '/builds?' + (onlyThisApp ? 'appId=' + encodeURIComponent(cm.appId) + '&' : '') + 'limit=' + limit + '&skip=' + page * limit);
        out.push(...builds);
        if (builds.length < limit || Date.parse(builds[builds.length - 1].createdAt) < sinceMs) break;
      }
      return out;
    },
    start: async (variables) => (await api('POST', '/builds', { appId: cm.appId, workflowId: cm.workflowId, branch: 'main', environment: { variables } })).buildId,
    cancel: (id) => api('POST', '/builds/' + id + '/cancel'),
    minutesLeft: async () => codemagicMinutesLeft((await api('GET', '/user')).user),
    // Authentication errors persist across retries, while service interruptions can clear before the deadline.
    async wait(id, { onFetched, notFoundRetryMs = 5000, notFoundWindowMs = 3 * 60000, deadlineMs = 60 * 60000, errorRetryMs = 20000, pollMs = 15000 } = {}) {
      let last = '';
      let fetched = false;
      let seen = false;
      let lastError = '';
      let lastErrorLogAt = 0;
      const t0 = Date.now();
      for (;;) {
        if (Date.now() - t0 > deadlineMs) throw new Error('Codemagic build timed out after ' + Math.round(deadlineMs / 60000) + ' min (last status: ' + (last || 'never read') + ')');
        let build;
        try { build = (await api('GET', '/builds/' + id)).build; seen = true; lastError = ''; } catch (e) {
          // Codemagic can briefly return 404 for a newly created build.
          if (e.status === 404 && !seen && Date.now() - t0 < notFoundWindowMs) { await sleep(notFoundRetryMs); continue; }
          if (e.status === 401 || e.status === 403 || e.status === 404) throw e;
          const msg = String(e.message).slice(0, 160);
          const now = Date.now();
          if (msg !== lastError || now - lastErrorLogAt >= 60000) {
            log(msg);
            lastErrorLogAt = now;
          }
          lastError = msg;
          await sleep(errorRetryMs);
          continue;
        }
        const actions = build.buildActions || [];
        if (!fetched && actions.some((a) => /Fetch and decrypt/.test(a.name) && a.status === 'success')) { fetched = true; await onFetched?.(); }
        const step = actions.find((a) => a.status === 'building')?.name;
        const line = 'ios (Codemagic): ' + build.status + (step ? ' (' + step + ')' : '');
        if (line !== last) { log(line); last = line; }
        if (CM_FINAL.includes(build.status)) {
          if (!fetched) await onFetched?.();
          log('time ios (Codemagic): ' + Math.round((Date.now() - t0) / 6000) / 10 + ' min');
          for (const a of actions) if (a.startedAt && a.finishedAt) log('time ios | ' + a.name + ' | ' + Math.round((Date.parse(a.finishedAt) - Date.parse(a.startedAt)) / 1000) + ' s');
          return build;
        }
        await sleep(pollMs);
      }
    },
    /** Downloads the artefacts (one file each, or one zip) into the artifact-folder layout openArtifacts reads. */
    async download(build, work, outDir) {
      const tmp = path.join(work, 'codemagic');
      fs.mkdirSync(tmp, { recursive: true });
      const files = [];
      for (const art of build.artefacts || []) {
        const r = await fetch(art.url, { headers: { 'x-auth-token': cm.token } });
        if (!r.ok) { log('could not download ' + art.name + ': HTTP ' + r.status); continue; }
        const f = path.join(tmp, path.basename(art.name));
        fs.writeFileSync(f, Buffer.from(await r.arrayBuffer()));
        if (!f.endsWith('.zip')) { files.push(f); continue; }
        execFileSync(tarBin, ['-xf', path.basename(f)], { cwd: tmp, stdio: 'ignore' });
        const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
        files.push(...walk(tmp).filter((x) => x.endsWith('.enc')));
      }
      for (const f of files) {
        const name = path.basename(f);
        const m = /^(app|build)-ios\.enc$/.exec(name) || /^(ios-.+)\.enc$/.exec(name);
        if (!m) continue;
        const folder = m[1] === 'app' || m[1] === 'build' ? m[1] + '-ios' : 'res-' + m[1];
        fs.mkdirSync(path.join(outDir, folder), { recursive: true });
        fs.copyFileSync(f, path.join(outDir, folder, name));
      }
      if (!files.length) log('Codemagic: no results came back');
    },
  };
}

// A release is a draft while its files are uploaded; gh then prints year 1 as its publication date.
const published = (x) => Date.parse(x?.publishedAt) > Date.parse('2020-01-01');
/** When a release was published (its createdAt is the commit's date), or when a draft was created (there createdAt is its own). */
export const releaseTime = (x) => Date.parse(published(x) ? x.publishedAt : x?.createdAt);

/** One call at a time per slot: a slot has its own workflow file (so its own run list), repository key and release prefix. */
export const SLOTS = [
  { workflow: 'app-qa.yml', secret: 'APP_QA_KEY', prefix: 'app-qa-' },
  { workflow: 'app-qa-2.yml', secret: 'APP_QA_KEY_2', prefix: 'app-qa2-' },
];

/** The jobs of a run; GitHub puts "app / " before the names when app-qa-2.yml calls app-qa.yml. */
export const runJobs = (view) => (view?.jobs || []).map((j) => ({ ...j, name: String(j.name).replace(/^app \/ /, '') }));

// Background iOS builds have their own key copy and can release the slot.
export function lockHolder(releases, nowMs = Date.now(), prefix = SLOTS[0].prefix) {
  const live = (releases || []).filter((x) => String(x?.tagName || '').startsWith(prefix) && !/ios-background$/.test(x?.name || '') && nowMs - releaseTime(x) <= 180 * 60000);
  live.sort((a, b) => published(b) - published(a) || releaseTime(a) - releaseTime(b) || String(a.tagName).localeCompare(String(b.tagName)));
  return live[0]?.tagName ?? null;
}

/** Title suffix of a release whose call has no GitHub run (iOS on Codemagic only): it is held without a run, so no orphan. */
export const NO_RUN_SUFFIX = ' no-gh-run';

// Allow time for dispatch and result collection, when a live caller may have no active GitHub run.
export function orphanedLocks(releases, runs, nowMs = Date.now(), { graceMin = 15, doneMin = 5, runsLimit = 50, prefix = SLOTS[0].prefix } = {}) {
  const list = runs || [];
  const oldestRun = list.length ? Math.min(...list.map((r) => Date.parse(r.createdAt))) : Infinity;
  const out = [];
  for (const x of releases || []) {
    const tag = String(x?.tagName || '');
    if (!tag.startsWith(prefix) || /ios-background$/.test(x?.name || '') || String(x?.name || '').endsWith(NO_RUN_SUFFIX)) continue;
    const at = releaseTime(x);
    const ageMin = (nowMs - at) / 60000;
    if (!(ageMin > graceMin) || ageMin > 180) continue;
    const run = list.find((r) => r.displayTitle === tag.slice(prefix.length));
    if (run) {
      if (run.status !== 'completed') continue;
      if ((nowMs - Date.parse(run.updatedAt)) / 60000 <= doneMin) continue;
    } else if (list.length >= runsLimit && oldestRun > at) continue;
    out.push(tag);
  }
  return out;
}

/** One artifact per name: a re-run job uploads a second one under the same name, and only the newest holds its result. */
export function newestArtifacts(artifacts) {
  const byName = new Map();
  for (const a of artifacts) {
    const seen = byName.get(a.name);
    if (!seen || a.created_at > seen.created_at || (a.created_at === seen.created_at && a.id > seen.id)) byName.set(a.name, a);
  }
  return [...byName.values()];
}

// Artifact storage can throttle downloads even after every job succeeds.
export function transientDownloadError(message) {
  return /\b50[0-4]\b|Egress is over|over the account limit|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|timed? ?out|unexpected EOF/i.test(String(message || ''));
}

/** Seconds to wait before retry n (1-based): 30, 60, 120, 240, 300, 300 (about 17 minutes in all). */
export const downloadBackoffS = (n) => Math.min(300, 30 * 2 ** (n - 1));

// Bounded downloads limit pressure on artifact storage.
export async function downloadAll(names, download, { concurrency = 6, retries = 6, cleanup = () => {}, log = () => {}, wait = sleep } = {}) {
  const queue = [...names];
  let failure = null;
  const one = async (name) => {
    for (let attempt = 0; ; attempt++) {
      try { await download(name); return; } catch (e) {
        const msg = String(e?.stderr || e?.message || e);
        if (attempt >= retries || !transientDownloadError(msg)) throw e;
        cleanup(name);
        log('download of ' + name + ' failed (' + msg.split('\n').find((l) => /error|HTTP/i.test(l))?.slice(0, 120) + '); retry ' + (attempt + 1) + '/' + retries + ' in ' + downloadBackoffS(attempt + 1) + ' s');
        await wait(downloadBackoffS(attempt + 1) * 1000);
      }
    }
  };
  const worker = async () => {
    while (!failure && queue.length) {
      try { await one(queue.shift()); } catch (e) { failure ??= e; }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, queue.length)) }, worker));
  if (failure) throw failure;
}
