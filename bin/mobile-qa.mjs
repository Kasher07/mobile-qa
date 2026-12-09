#!/usr/bin/env node
// mobile-qa: real-phone screenshots of PUBLIC pages on GitHub Actions in the public repo Kasher07/mobile-qa
// (iOS Simulator Safari + Android emulator Chrome), then download the results and delete the run.
// Private pages (kit-qa qa-agent sites): kit-qa exec <site> -- node bin/mobile-qa.mjs --private </path> [more paths] (see README)
// Usage: node bin/mobile-qa.mjs <url> [more urls] [--platforms ios,android] [--out DIR] [--segments N]
//        [--ios-device "iPhone SE (3rd generation)"] [--file urls.txt] [--keep] [--sweep-only]
//        [--steps flows.json [--allow-writes "<reason>"]]   scripted steps: tap, type, key, back, swipe, expect, shot (README)
// Exit: 0 no issues, 1 issues found, 2 run failed / bad input / tool error.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runPrivate } from './private-qa.mjs';
import { parseFlows, readStepDocs, mergeStepDocs, reportFlows, flowCountIssue, clean, FlowError } from '../runner/flows.mjs';

const REPO = process.env.MOBILE_QA_REPO || 'Kasher07/mobile-qa';
const ACCOUNT = process.env.MOBILE_QA_ACCOUNT || 'Kasher07';
const WORKFLOW = 'mobile-qa.yml';
const API = 'https://api.github.com';
const PER_RUN = 12; // URLs per run: one simulator/emulator boot serves them all
const MAX_RUNS = 3; // runs per call (free accounts run 5 macOS jobs at once)
const POLL_MS = 20000;
const DEADLINE_MS = 75 * 60000;
const MAX_RERUNS = 2; // GitHub sometimes never assigns a macOS runner ("not acquired ... capacity constraints")

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (s) => console.log('[mobile-qa] ' + s);
class InputError extends Error {}

// ---- args
// One URL per line; blank lines and lines starting with # are ignored.
export function readUrlFile(f) {
  // Plain list or markdown: every http(s) URL outside a # line is taken; prose and bullets around it are ignored.
  return fs.readFileSync(f, 'utf8').split(/\r?\n/).filter((l) => !l.trim().startsWith('#')).flatMap((l) => l.match(/https?:\/\/[^\s<>`"')]+/g) || []);
}
export function parseArgs(argv) {
  const opts = { platforms: 'ios,android', out: null, segments: 6, iosDevice: '', iosMode: 'webdriver', keep: false, sweepOnly: false, private: false, steps: null, allowWrites: null, allowPost: [], platformsExplicit: false, iosNotAsked: false, urls: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--platforms') {
      opts.platforms = argv[++i];
      opts.platformsExplicit = true;
    }
    else if (a === '--out') opts.out = argv[++i];
    else if (a === '--segments') opts.segments = Number(argv[++i]);
    else if (a === '--ios-device') opts.iosDevice = argv[++i] || '';
    else if (a === '--keep') opts.keep = true;
    else if (a === '--sweep-only') opts.sweepOnly = true;
    else if (a === '--private') opts.private = true;
    else if (a === '--ios-mode') opts.iosMode = argv[++i];
    else if (a === '--steps') (opts.steps ||= []).push(argv[++i]);
    else if (a === '--allow-post') opts.allowPost.push(argv[++i]);
    else if (a === '--allow-writes') opts.allowWrites = argv[++i];
    else if (a === '--file') opts.urls.push(...readUrlFile(argv[++i]));
    else if (a === '-h' || a === '--help') {
      console.log(fs.readFileSync(new URL(import.meta.url), 'utf8').split('\n').slice(1, 7).join('\n'));
      process.exit(0);
    } else if (a.startsWith('--')) throw new InputError('unknown option ' + a);
    else opts.urls.push(a);
  }
  if (!/^(ios|android|ios,android|android,ios)$/.test(opts.platforms || '')) throw new InputError('--platforms must be ios, android or ios,android');
  if (!Number.isInteger(opts.segments) || opts.segments < 1 || opts.segments > 12) throw new InputError('--segments must be 1..12');
  if (/[\r\n]/.test(opts.iosDevice)) throw new InputError('bad --ios-device');
  if (!/^(webdriver|openurl)$/.test(opts.iosMode)) throw new InputError('--ios-mode must be webdriver or openurl');
  if (opts.steps !== null && opts.steps.some((s) => !s)) throw new InputError('--steps needs a file');
  if (opts.allowPost.length && !opts.steps) throw new InputError('--allow-post <path> needs --steps');
  if (opts.allowPost.some((p) => !p)) throw new InputError('--allow-post needs a path');
  // Flows run on Android only unless iOS is asked for explicitly (iOS is slow, its guard is a script, and it failed 3 of 3 in the pilot).
  if (opts.steps && !opts.platformsExplicit) {
    opts.platforms = 'android';
    opts.iosNotAsked = true;
  }
  if (opts.allowWrites !== null && (!opts.steps || !String(opts.allowWrites).trim())) throw new InputError('--allow-writes "<reason>" needs --steps and a non-empty reason');
  if (opts.steps && opts.sweepOnly) throw new InputError('--steps cannot be combined with --sweep-only');
  if (opts.private && (opts.keep || opts.sweepOnly)) throw new InputError('--private cannot be combined with --keep or --sweep-only (a private run is always deleted)');
  return opts;
}

// ---- guard: the repo is public, so only public pages and nothing secret-looking in URLs
const SECRET_PARTS = new Set(['token', 'accesstoken', 'key', 'apikey', 'secret', 'sig', 'signature', 'auth', 'authorization',
  'code', 'pass', 'password', 'passwd', 'pwd', 'session', 'sessionid', 'sid', 'jwt', 'otp', 'credential', 'credentials', 'nonce', 'ticket']);
const secretName = (k) => {
  const low = k.toLowerCase();
  if (/^x-(amz|goog)-/.test(low)) return true;
  return SECRET_PARTS.has(low.replace(/[^a-z0-9]/g, '')) || low.split(/[^a-z0-9]+/).some((p) => SECRET_PARTS.has(p));
};
// JWTs and long random strings without separators (slugs have hyphens, so they pass).
const secretValue = (v) =>
  /^eyJ[A-Za-z0-9_-]{10,}/.test(v) || // JWT
  /^(?=[A-Za-z0-9_]*\d)(?=[A-Za-z0-9_]*[A-Za-z])[A-Za-z0-9_]{24,}$/.test(v) || // long random string
  /^[A-Za-z0-9+/_-]{16,}={1,2}$/.test(v) || // base64 with padding
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v) || // UUID
  v.split(/[-_.~]/).some((part) => part.length >= 16 && /\d/.test(part) && /[A-Za-z]/.test(part)); // token inside a slug
const PERSONAL = /^(e?mail|email_?address|phone|tel|telephone|sdt|mobile|cell|address|dia_?chi|cccd|cmnd|passport|dob)$/i;
const personalValue = (v) => /[^\s@]+@[^\s@]+\.[a-z]{2,}/i.test(v);
const TUNNEL = /(^|\.)(trycloudflare\.com|ngrok\.io|ngrok\.app|ngrok-free\.app|ngrok-free\.dev|loca\.lt|localtunnel\.me|serveo\.net|localhost\.run|lhr\.life|pinggy\.link|devtunnels\.ms)$/;
const decode = (s) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};
const privateIPv4 = (h) =>
  /^(127|10|0)\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h) || /^172\.(1[6-9]|2\d|3[01])\./.test(h) || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(h);

export function checkUrl(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    return { why: 'not a URL' };
  }
  if (!/^https?:$/.test(u.protocol)) return { why: 'only http(s)' };
  const h = u.hostname.toLowerCase().replace(/\.$/, '');
  if (h.startsWith('[')) return { why: 'IP address literal, use the public hostname' };
  if (h === 'localhost' || /\.(localhost|local|internal|lan|home|corp)$/.test(h)) return { why: 'local host (runner cannot reach it)' };
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h) && privateIPv4(h)) return { why: 'private IP (runner cannot reach it)' };
  if (!h.includes('.')) return { why: 'single-label host (not public)' };
  if (TUNNEL.test(h)) return { why: 'tunnel to a private machine (not a public page)' };
  try {
    decodeURIComponent(u.pathname + u.search + u.hash);
  } catch {
    return { why: 'malformed percent-encoding' };
  }
  if (u.username || u.password) return { why: 'credentials in URL (public repo)' };
  const params = [...u.searchParams].map((kv) => ['query', ...kv]);
  if (u.hash.length > 1) for (const kv of new URLSearchParams(u.hash.slice(1))) params.push(['fragment', ...kv]);
  for (const [where, k, v] of params) {
    if (secretName(k)) return { why: where + ' parameter "' + k + '" looks secret (public repo)' };
    if (PERSONAL.test(k) || personalValue(v) || personalValue(k)) return { why: where + ' parameter "' + k + '" carries personal data (public repo)' };
    if (secretValue(v) || (!v && secretValue(k))) return { why: where + ' value of "' + k + '" looks like a token (public repo)' };
  }
  for (const seg of u.pathname.split('/')) if (secretValue(decode(seg)) || personalValue(decode(seg))) return { why: 'path segment looks like a token or personal data (public repo)' };
  if (/[,\s]/.test(u.href)) return { why: 'comma or space in URL (the runner splits on them)' };
  return { href: u.href };
}

// Typed or matched text travels as a public workflow input in public mode: nothing secret-looking or personal goes.
export function textGuard(t) {
  const words = t.split(/\s+/); // the URL heuristics expect one word: a sentence with a digit in it is not a token
  if (words.some((w) => w && (secretValue(w) || personalValue(w)))) return 'looks like a secret or personal data (public repo: the steps are a public workflow input)';
  return null;
}

// Reads and validates the steps file (public mode: starts are public URLs, all rules of checkUrl apply). Returns parseFlows' result.
export function readFlows(files, { allowWrites = null, allowPost = [] } = {}) {
  try {
    const doc = mergeStepDocs(readStepDocs([].concat(files)), { allowWrites: allowWrites === null ? null : String(allowWrites), allowPost });
    return parseFlows(doc, {
      textGuard,
      noWrites: process.env.KITQA_NO_WRITES === '1', // set by kit-qa --mint: a write-protected session never opts out of the guard
      checkStart: (s, where) => {
        const c = checkUrl(s);
        if (c.why) throw new FlowError(where + ': refused start URL: ' + c.why);
        return c.href;
      },
    });
  } catch (e) {
    if (e instanceof FlowError) throw new InputError(e.message);
    throw e;
  }
}

// ---- GitHub API with rate-limit handling
let token = null;
async function api(method, p, body, { retry = true } = {}, attempt = 0) {
  let r;
  try {
    r = await fetch(API + p, {
      method,
      headers: {
        authorization: 'Bearer ' + token,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'kit-mobile-qa',
        'content-type': 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(60000),
    });
  } catch (e) {
    if (retry && attempt < 4) {
      await sleep(5000 * (attempt + 1));
      return api(method, p, body, { retry }, attempt + 1);
    }
    throw new Error(method + ' ' + p + ': ' + e.message);
  }
  const text = await r.text();
  if ((r.status === 403 || r.status === 429) && attempt < 4) {
    const retryAfter = Number(r.headers.get('retry-after')) || 0;
    const primary = r.headers.get('x-ratelimit-remaining') === '0';
    const secondary = /secondary rate limit|abuse/i.test(text);
    if (retryAfter || primary || secondary) {
      const reset = Number(r.headers.get('x-ratelimit-reset')) || 0;
      let wait = retryAfter ? retryAfter * 1000 : primary ? reset * 1000 - Date.now() + 2000 : 60000 * (attempt + 1);
      wait = Math.min(Math.max(wait, 60000), 15 * 60000);
      log('GitHub ' + (primary ? 'rate' : 'secondary rate') + ' limit, waiting ' + Math.round(wait / 1000) + 's');
      await sleep(wait);
      return api(method, p, body, { retry }, attempt + 1);
    }
  }
  if (r.status >= 500 && retry && attempt < 4) {
    await sleep(10000 * (attempt + 1));
    return api(method, p, body, { retry }, attempt + 1);
  }
  if (!r.ok) {
    const e = new Error(method + ' ' + p + ' -> ' + r.status + ' ' + text.slice(0, 300));
    e.status = r.status;
    throw e;
  }
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}
const ghEnv = () => Object.assign({}, process.env, { GH_TOKEN: token });
const runUrl = (id) => 'https://github.com/' + REPO + '/actions/runs/' + id;

// ---- state shared with cleanup
const runs = [];
let outDir = null;
let opts = null;
let flowsJson = ''; // the validated steps (wire form) of this call; sent with the first run only

async function findRunByTitle(rid) {
  const l = await api('GET', '/repos/' + REPO + '/actions/workflows/' + WORKFLOW + '/runs?event=workflow_dispatch&per_page=30');
  const m = ((l && l.workflow_runs) || []).find((x) => x.display_title === rid);
  return m ? m.id : null;
}

// macOS runner pools tried in order when GitHub never starts the iOS job (capacity constraints on one pool).
// Tested 2026-11-18: macos-15-intel works (slow, ~17 min for one page); macos-26 never got a Safari WebDriver session.
const IOS_POOLS = (process.env.MOBILE_QA_IOS_POOLS || 'macos-15,macos-15-intel').split(',');

async function dispatch(chunk, i, baseId, total, extra = {}) {
  const rid = (total > 1 ? baseId + '-' + (i + 1) : baseId) + (extra.suffix || '');
  const platforms = extra.platforms || opts.platforms;
  const pool = extra.pool || 0;
  let id = null;
  try {
    // Never retried: a POST that timed out may still have queued a run (duplicates would stay public).
    const res = await api('POST', '/repos/' + REPO + '/actions/workflows/' + WORKFLOW + '/dispatches', {
      ref: process.env.MOBILE_QA_REF || 'main', // a branch name only to test a workflow change before it is merged
      inputs: { urls: chunk.length ? chunk.join('\n') : 'flows', flows: i === 0 ? flowsJson : '', platforms, request_id: rid, max_segments: String(opts.segments), ios_device: opts.iosDevice, ios_runner: IOS_POOLS[pool], ios_mode: opts.iosMode, test_fault: process.env.MOBILE_QA_TEST_FAULT || 'none' },
      return_run_details: true,
    }, { retry: false });
    id = res && (res.workflow_run_id || res.id);
  } catch (e) {
    if (e.status && e.status < 500 && e.status !== 408) throw e;
    log('dispatch ' + rid + ' uncertain (' + e.message.slice(0, 120) + '), looking for its run');
  }
  for (let t = 0; !id && t < 12; t++) {
    await sleep(5000);
    id = await findRunByTitle(rid);
  }
  if (!id) throw new Error('could not find the run of ' + rid);
  const dir = extra.dir || (total > 1 ? path.join(outDir, 'part' + (i + 1)) : outDir);
  const r = { rid, id, chunk, i, total, platforms, pool, status: 'queued', conclusion: null, dir, deleted: false, downloaded: false, reruns: 0 };
  runs.push(r);
  log('run ' + rid + ' -> ' + runUrl(id) + ' (' + chunk.length + ' URLs, ' + platforms + (platforms.includes('ios') ? ', iOS on ' + IOS_POOLS[pool] : '') + ')');
  return r;
}

function download(r) {
  fs.mkdirSync(r.dir, { recursive: true });
  try {
    execFileSync('gh', ['run', 'download', String(r.id), '-R', REPO, '-D', r.dir], { env: ghEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    log(r.rid + ': download failed: ' + String(e.stderr || e.message).slice(0, 200));
  }
  const want = (r.platforms || opts.platforms).split(',');
  return want.every((p) => fs.existsSync(path.join(r.dir, p, 'results.json')));
}

function saveFailedLog(r) {
  try {
    const out = execFileSync('gh', ['run', 'view', String(r.id), '-R', REPO, '--log-failed'], { env: ghEnv(), encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'pipe'] });
    let text = out;
    if (!text.trim()) {
      // A job cancelled by its timeout has no "failed step": keep the tail of the whole log instead.
      const all = execFileSync('gh', ['run', 'view', String(r.id), '-R', REPO, '--log'], { env: ghEnv(), encoding: 'utf8', maxBuffer: 256 << 20, stdio: ['ignore', 'pipe', 'pipe'] });
      text = all.split('\n').slice(-600).join('\n');
    }
    fs.mkdirSync(r.dir, { recursive: true });
    fs.writeFileSync(path.join(r.dir, 'failed.log'), text);
    log(r.rid + ': failed-step log saved to ' + path.join(r.dir, 'failed.log'));
  } catch (e) {
    log(r.rid + ': could not save the failed log: ' + String(e.stderr || e.message).slice(0, 200));
  }
}

async function removeRun(r) {
  if (r.deleted || opts.keep) return;
  try {
    await api('DELETE', '/repos/' + REPO + '/actions/runs/' + r.id);
    r.deleted = true;
  } catch (e) {
    log(r.rid + ': delete failed (' + e.message.slice(0, 120) + '); delete it by hand: ' + runUrl(r.id));
  }
}

// Leaves nothing public behind: cancels unfinished runs, keeps failed logs locally, deletes every run whose results
// are safe on disk (or that failed). A successful run whose download failed is kept so it can be downloaded again.
let cleaning = null;
function cleanup(reason) {
  if (cleaning) return cleaning;
  cleaning = (async () => {
    for (const r of runs) {
      if (r.deleted) continue;
      if (r.status !== 'completed') {
        log(r.rid + ': cancelling (' + reason + ')');
        await api('POST', '/repos/' + REPO + '/actions/runs/' + r.id + '/cancel').catch(() => {});
        for (let t = 0; t < 12; t++) {
          await sleep(5000);
          const v = await api('GET', '/repos/' + REPO + '/actions/runs/' + r.id).catch(() => null);
          if (!v || v.status === 'completed') break;
        }
        saveFailedLog(r);
        await removeRun(r);
      } else if (r.finished) {
        continue;
      } else if (r.downloaded || r.conclusion !== 'success') {
        await removeRun(r);
      } else {
        log(r.rid + ': kept (results not downloaded): ' + runUrl(r.id) + ' - artifacts expire in 1 day, delete it after');
      }
    }
  })();
  return cleaning;
}
// Public calls only: a private call registers its own handlers (bin/private-qa.mjs); these would run the public cleanup on an empty
// list and exit before the private cleanup finished.
function installPublicSignalHandlers() {
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK']) {
    process.on(sig, () => {
      log('interrupted, cleaning up');
      cleanup('interrupted').finally(() => process.exit(2));
    });
  }
}

// A caller killed hard (TerminateProcess on Windows runs no handler) leaves its run public. Every call first
// sweeps runs of this workflow that no live caller can still own: finished more than STALE_DONE_MIN ago, or
// started more than STALE_RUNNING_MIN ago (past any caller's deadline). Only "mq-" runs; --keep runs are "mqk-".
// Both thresholds are above DEADLINE_MS, so a live caller never loses a run it still waits for.
const STALE_DONE_MIN = Number(process.env.MOBILE_QA_STALE_DONE_MIN || 120);
const STALE_RUNNING_MIN = Number(process.env.MOBILE_QA_STALE_RUNNING_MIN || 150);
async function sweep() {
  const l = await api('GET', '/repos/' + REPO + '/actions/workflows/' + WORKFLOW + '/runs?per_page=50');
  const now = Date.now();
  let n = 0;
  for (const x of (l && l.workflow_runs) || []) {
    if (!/^mq-/.test(x.display_title || '')) continue;
    const ageMin = (now - Date.parse(x.updated_at || x.created_at)) / 60000;
    const startedMin = (now - Date.parse(x.run_started_at || x.created_at)) / 60000;
    if (x.status === 'completed' && ageMin > STALE_DONE_MIN) {
      await api('DELETE', '/repos/' + REPO + '/actions/runs/' + x.id).catch(() => {});
      n++;
    } else if (x.status !== 'completed' && startedMin > STALE_RUNNING_MIN) {
      await api('POST', '/repos/' + REPO + '/actions/runs/' + x.id + '/cancel').catch(() => {});
      log('cancelled abandoned run ' + x.display_title + ' (deleted on a later call)');
    }
  }
  if (n) log('swept ' + n + ' abandoned run(s)');
}

// What to do with a finished run whose jobs did not all succeed. Only jobs that never got a runner (no runner name, no
// steps) are retried: a real failure is reported, never retried until green. A starved iOS job moves to the next macOS
// pool when there is one; otherwise the starved jobs are re-run in place.
export function starvedAction(jobs, pool, poolCount) {
  const bad = (jobs || []).filter((x) => x.conclusion !== 'success' && x.conclusion !== 'skipped');
  const starved = bad.filter((x) => !x.runner_name && !(x.steps || []).length);
  const redo = starved.map((x) => x.name).sort().join(',');
  if (!bad.length || starved.length !== bad.length) return { action: 'none', redo };
  if (starved.some((x) => x.name === 'ios') && pool < poolCount - 1) return { action: 'move', redo };
  return { action: 'rerun', redo };
}

// What counts as an issue (bad) or a remark (notes) for one page. Exported for tests: a broken page must never be "ok".
// Runner / simulator / session tool failures (xcrun or simctl timing out, Safari or WebDriver session not created, safaridriver) say
// nothing about the page: they are "could not run" (exit 2), never a page issue (exit 1). A page's own failures (HTTP, overflow, JS) are not here.
const TOOL_ERROR = /ETIMEDOUT|\bxcrun\b|\bsimctl\b|safaridriver|session not created|could not create (a )?session|no WebDriver session|^webdriver .*(abort|timeout|ECONN|UND_ERR)|system window null|not checked: the job time budget|not checked: the emulator network never came up/i;
export function isToolError(msg) {
  return TOOL_ERROR.test(String(msg || ''));
}

// A real page issue wins (never hidden behind "could not run"); 2 only when nothing real was found and something could not run.
export function exitCode({ results, failedRuns, issues, couldNotRun }) {
  if (!results) return 2;
  if (issues) return 1;
  return failedRuns || couldNotRun ? 2 : 0;
}

export function verdict(p) {
  const pr = p.probe || {};
  const bad = [];
  const notes = [];
  const infra = [];
  if (p.error) (isToolError(p.error) ? infra : bad).push('ERROR ' + p.error);
  if (!p.probe && !p.error) bad.push('not checked (no page probe' + (p.mode ? ', mode ' + p.mode : '') + ')');
  const pr0 = p.probe || {};
  if (pr0.challenge) bad.push('blocked by ' + pr0.challenge + ' bot protection: page not checked (users do not see this; it hits automated browsers on GitHub IPs)');
  else if (p.status && p.status >= 400) {
    // A status from the runner's own request (iOS fallback) is a hint only: bot rules answer 403/429/503 to it while
    // Safari got the real page.
    if (p.statusSource && [401, 403, 429, 503].includes(p.status) && (pr0.textLen || 0) > 200) notes.push('server answered ' + p.status + ' to a non-browser request (Safari got the page)');
    else bad.push('HTTP ' + p.status);
  }
  if (p.probe) {
    let from = null;
    let to = null;
    try {
      from = new URL(p.url);
      to = pr.href ? new URL(pr.href) : null;
    } catch {}
    if (to && !/^https?:$/.test(to.protocol)) bad.push('browser error page (' + to.protocol + ')');
    else if (to && from && to.hostname.replace(/^www\./, '') !== from.hostname.replace(/^www\./, '')) bad.push('redirected to another host: ' + to.hostname);
    else if (to && from && to.pathname.replace(/\/$/, '') !== from.pathname.replace(/\/$/, '')) notes.push('redirected to ' + to.pathname);
    if (/^(Safari Can.t Open the Page|Cannot Open Page|Failed to open page)$/i.test(pr.title || '')) bad.push('browser error page');
    if (pr.overflowX) bad.push('horizontal overflow ' + pr.scrollWidth + '>' + pr.innerWidth + ' [' + (pr.wide || []).slice(0, 3).join('; ') + ']');
    if (!pr.viewportMeta) bad.push('no viewport meta');
    else if ((pr.scale && pr.scale < 0.98) || (pr.innerWidthRaw && pr.screenWidth && pr.innerWidthRaw > pr.screenWidth + 1)) bad.push('page wider than the screen (browser zoomed out or widened the viewport)');
    if (typeof pr.textLen === 'number' && pr.textLen < 20 && !pr.media) bad.push('blank page (no text or images)');
  }
  if ((p.pageErrors || []).length) bad.push(p.pageErrors.length + ' JS errors: ' + p.pageErrors[0]);
  if (!(p.shots || []).length) bad.push('no screenshot');
  if (p.overlay) bad.push('a system window covered the page: ' + p.overlay);
  for (const n of p.notes || []) notes.push(n); // the runner's own remarks on this page
  if (p.retried && !p.error) notes.push('passed on a second try (first: ' + p.retried + ')');
  if ((p.consoleErrors || []).length) notes.push(p.consoleErrors.length + ' console errors');
  if (p.infraNoise) notes.push(p.infraNoise + ' Cloudflare Page Shield/Turnstile console lines (not the page)');
  if ((p.failedRequests || []).length) notes.push(p.failedRequests.length + ' failed requests');
  if ((pr.smallTapTargets || []).length) notes.push(pr.smallTapTargets.length + ' tap targets <24px');
  if (p.segmentsNeeded && p.segmentsNeeded > (p.shots || []).length) notes.push('screens ' + (p.shots || []).length + '/' + p.segmentsNeeded + ' (raise --segments to see the rest)');
  return { bad, notes, infra };
}

export function iosInfraSummaryLine(res) {
  const stages = ['boot', 'safari-launch', 'webdriver-session'];
  if (res.platform !== 'ios' || !stages.includes(res.iosInfraStage)) return null;
  return 'mobile-qa: ios-infra stage=' + res.iosInfraStage;
}

function findResults(dir) {
  const found = [];
  if (!fs.existsSync(dir)) return found;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) found.push(...findResults(p));
    else if (e.name === 'results.json') found.push(p);
  }
  return found;
}

async function main() {
  opts = parseArgs(process.argv.slice(2));
  if (opts.private) return runPrivate(opts, { verdict, starvedAction, iosPools: IOS_POOLS, InputError });
  installPublicSignalHandlers();
  const urls = [];
  if (opts.sweepOnly) opts.urls = [];
  for (const raw of [...new Set(opts.urls)]) {
    const c = checkUrl(raw);
    if (c.why) throw new InputError('refused ' + raw + ': ' + c.why);
    if (!urls.includes(c.href)) urls.push(c.href);
  }
  let flows = null;
  if (opts.steps) {
    flows = readFlows(opts.steps, { allowWrites: opts.allowWrites, allowPost: opts.allowPost });
    flowsJson = flows.wireJson;
    if (flows.allowPost.length) log('POST allowed (read-style RPC only, exact same-origin paths) on: ' + flows.allowPost.join(', '));
    if (opts.iosNotAsked) log('flows run on Android only (iOS was not asked: add --platforms ios,android to include it)');
  }
  if (!urls.length && !flows && !opts.sweepOnly) throw new InputError('no URLs. Usage: node bin/mobile-qa.mjs <url> [more urls] [--platforms ios,android] [--steps flows.json]');
  if (urls.length > PER_RUN * MAX_RUNS) throw new InputError('max ' + PER_RUN * MAX_RUNS + ' URLs per call (got ' + urls.length + '); split the list');

  try {
    token = execFileSync('gh', ['auth', 'token', '--user', ACCOUNT], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch (e) {
    throw new InputError('gh could not give the ' + ACCOUNT + ' token (' + String(e.stderr || e.message).trim().slice(0, 160) +
      '). If it is not logged in: gh auth login --web --scopes workflow, then gh auth switch --user KitTran1307');
  }

  try {
    await sweep();
  } catch (e) {
    log('sweep skipped: ' + e.message.slice(0, 120));
    if (opts.sweepOnly) return 2;
  }
  if (opts.sweepOnly) return 0;
  const baseId = (opts.keep ? 'mqk-' : 'mq-') + new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '') + '-' + Math.random().toString(36).slice(2, 6);
  outDir = path.join(path.resolve(opts.out || path.join(os.tmpdir(), 'mobile-qa')), baseId); // always a fresh folder
  fs.mkdirSync(outDir, { recursive: true });
  const chunks = [];
  for (let i = 0; i < urls.length; i += PER_RUN) chunks.push(urls.slice(i, i + PER_RUN));
  if (!chunks.length && flows) chunks.push([]); // flows only: one run, no plain pages
  for (const [i, chunk] of chunks.entries()) await dispatch(chunk, i, baseId, chunks.length); // serial: GitHub asks for no concurrent writes

  // wait: one request per unfinished run per poll (~3/min per run, far under 5000/h). Each run is downloaded and
  // deleted as soon as it finishes, so its results never depend on the other runs of this call.
  const t0 = Date.now();
  await sleep(30000);
  while (runs.some((r) => !r.finished)) {
    if (Date.now() - t0 > DEADLINE_MS) {
      log('timed out after ' + Math.round(DEADLINE_MS / 60000) + ' min');
      await cleanup('timeout');
      return 2;
    }
    for (const r of runs.filter((x) => !x.finished)) {
      const v = await api('GET', '/repos/' + REPO + '/actions/runs/' + r.id);
      if ((v.run_attempt || 1) < (r.minAttempt || 1)) continue; // a re-run not visible yet
      if (v.status !== r.status) log(r.rid + ': ' + v.status + (v.conclusion ? ' (' + v.conclusion + ')' : '') + ' after ' + Math.round((Date.now() - t0) / 1000) + 's');
      r.status = v.status;
      r.conclusion = v.conclusion;
      if (r.status !== 'completed') continue;
      let conclusion = r.conclusion;
      let jobs = null;
      if (process.env.MOBILE_QA_TEST_STARVE_IOS === '1' && r.pool === 0 && r.platforms.includes('ios')) {
        // Fault injection for the pool fallback test: pretend GitHub never started the iOS job on the first pool.
        jobs = ((await api('GET', '/repos/' + REPO + '/actions/runs/' + r.id + '/jobs?filter=latest')).jobs || []).map((x) =>
          x.name === 'ios' ? Object.assign({}, x, { conclusion: 'cancelled', runner_name: '', steps: [] }) : x);
        conclusion = 'failure';
        log(r.rid + ': TEST: treating the iOS job as never started');
      }
      if (conclusion !== 'success' && r.reruns < MAX_RERUNS) {
        if (!jobs) jobs = (await api('GET', '/repos/' + REPO + '/actions/runs/' + r.id + '/jobs?filter=latest')).jobs || [];
        const act = starvedAction(jobs, r.pool, IOS_POOLS.length);
        if (act.action === 'move') {
          // Another macOS pool usually has capacity: keep what this run produced, start the starved platforms on the next pool.
          r.downloaded = download(r);
          await removeRun(r);
          r.replaced = true;
          r.finished = true;
          log(r.rid + ': GitHub gave no runner to ' + act.redo + ' on ' + IOS_POOLS[r.pool] + ', moving it to ' + IOS_POOLS[r.pool + 1]);
          if (process.env.MOBILE_QA_TEST_STARVE_IOS === '1') for (const p of act.redo.split(',')) fs.rmSync(path.join(r.dir, p), { recursive: true, force: true }); // the injected job really ran: drop its output like a starved job has none
          await dispatch(r.chunk, r.i, baseId, r.total, { suffix: '-p' + (r.pool + 1), platforms: act.redo, pool: r.pool + 1, dir: path.join(r.dir, 'on-' + IOS_POOLS[r.pool + 1]) });
          continue;
        }
        if (act.action === 'rerun') {
          r.reruns++;
          r.minAttempt = (v.run_attempt || 1) + 1;
          log(r.rid + ': GitHub gave no runner to ' + act.redo + ', re-running (' + r.reruns + '/' + MAX_RERUNS + ')');
          await api('POST', '/repos/' + REPO + '/actions/runs/' + r.id + '/rerun-failed-jobs');
          r.status = 'queued';
          r.conclusion = null;
          continue;
        }
      }
      r.downloaded = download(r);
      if (!r.downloaded && r.conclusion === 'success') {
        await sleep(10000);
        r.downloaded = download(r);
      }
      if (r.conclusion !== 'success') {
        log(r.rid + ': run ' + r.conclusion);
        saveFailedLog(r);
      }
      if (r.downloaded || r.conclusion !== 'success') await removeRun(r);
      else log(r.rid + ': kept (results not downloaded): ' + runUrl(r.id) + ' - the next call sweeps it after ' + STALE_DONE_MIN + ' min');
      r.finished = true;
    }
    if (runs.some((r) => !r.finished)) await sleep(POLL_MS + Math.floor(Math.random() * 3000));
  }

  // summary
  let issues = 0;
  let couldNotRun = 0;
  const lines = ['# mobile-qa ' + baseId, ''];
  if (opts.iosNotAsked) lines.push('note: flows ran on Android only: iOS was not asked (add --platforms ios,android with --steps to include it).', '');
  if (flows && flows.allowPost.length) lines.push('POST allowed (read-style RPC) on: ' + flows.allowPost.join(', '), '');
  // A replacement run writes below its first run's folder: take each results file once.
  const files = [...new Set(runs.flatMap((r) => findResults(r.dir)))];
  for (const f of files) {
    let res;
    try {
      res = JSON.parse(fs.readFileSync(f, 'utf8'));
    } catch (e) {
      lines.push('- unreadable ' + f + ': ' + e.message, '');
      issues++;
      continue;
    }
    const dir = path.dirname(f);
    lines.push('## ' + res.platform + ': ' + res.device + ', ' + res.browser + ' (' + res.mode + ')', '');
    const infraLine = iosInfraSummaryLine(res);
    if (infraLine) lines.push(infraLine, '');
    if (res.platform === 'ios') lines.push('iOS: JS errors are not captured (WebDriver has no console); the Android section covers them.', '');
    if (res.platform === 'ios' && (res.flows || []).length) lines.push('iOS flows: element clicks and key input are WebDriver commands (synthesized, not a finger); the write guard is a page script injected after each document loads (see each flow summary).', '');
    for (const n of res.notes || []) lines.push('note: ' + n);
    if ((res.notes || []).length) lines.push('');
    for (const p of res.pages || []) {
      const { bad, notes, infra } = verdict(p);
      // An iOS run that never got a Safari session has no probe: that is the runner's failure, not an unchecked page.
      if (infraLine && !p.probe) for (let k = bad.length - 1; k >= 0; k--) if (/^not checked/.test(bad[k])) infra.push(bad.splice(k, 1)[0]);
      issues += bad.length;
      couldNotRun += infra.length;
      lines.push('- ' + p.url + ' :: ' + (infra.length ? 'COULD NOT RUN (runner/simulator problem, not the page): ' + infra.join(' | ') + (bad.length ? ' | ' : '') : '') + (bad.length ? 'ISSUES: ' + bad.join(' | ') : infra.length ? '' : 'ok') + (notes.length ? ' (' + notes.join(', ') + ')' : ''));
      for (const s of p.shots || []) lines.push('  - ' + path.join(dir, s));
    }
    if (res.flowsSkipped) lines.push('note: ' + clean(res.flowsSkipped, 300), '');
    if (Array.isArray(res.flows) && res.flows.length) {
      const fr = reportFlows(res, dir, {});
      issues += fr.issues;
      lines.push(...fr.lines);
    }
    if (flows) {
      const ci = flowCountIssue(res, flows.flows.length, { noWrites: flows.noWrites });
      if (ci) {
        issues++;
        lines.push('- flows :: ISSUES: ' + ci);
      }
    }
    lines.push('');
  }
  const failed = runs.filter((r) => !r.replaced && (r.conclusion !== 'success' || !r.downloaded));
  if (failed.length) lines.push('Runs without full results: ' + failed.map((r) => r.rid + ' (' + r.conclusion + (r.downloaded ? '' : ', not downloaded') + ')').join(', '));
  for (const r of failed) {
    const fl = path.join(r.dir, 'failed.log');
    if (!fs.existsSync(fl)) continue;
    const errs = fs.readFileSync(fl, 'utf8').split('\n').filter((l) => /\bError\b|##\[error\]/.test(l)).slice(-3);
    for (const e of errs) lines.push('  ' + r.rid + ': ' + e.replace(/^.*?Z /, '').slice(0, 300));
  }
  fs.writeFileSync(path.join(outDir, 'summary.md'), lines.join('\n'));
  console.log(lines.join('\n'));
  log('summary: ' + path.join(outDir, 'summary.md'));
  return exitCode({ results: files.length, failedRuns: failed.length, issues, couldNotRun });
}

const sameFile = (a, b) => {
  try {
    return fs.realpathSync(a).toLowerCase() === fs.realpathSync(b).toLowerCase();
  } catch {
    return false;
  }
};
const isMain = !!process.argv[1] && sameFile(process.argv[1], fileURLToPath(import.meta.url));
if (isMain) {
  main()
    .then((code) => process.exit(code))
    .catch(async (e) => {
      log((e instanceof InputError ? '' : 'error: ') + e.message);
      if (runs.length) await cleanup('error');
      process.exit(2);
    });
}
