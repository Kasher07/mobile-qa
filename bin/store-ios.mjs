#!/usr/bin/env node
// Store build of an Expo app for iOS without EAS's cloud builders (for when the EAS free plan's iOS builds run out):
// "eas build --local" + "eas submit" on a hosted Mac, signed with the credentials stored on EAS and uploaded to App Store
// Connect (TestFlight) with the App Store Connect key stored on EAS.
//
//   EXPO_TOKEN=... node bin/store-ios.mjs --app <expo project dir> [--profile production] [--lane auto|github|codemagic]
//                                         [--github-queue-min 15] [--xcode 27.1] [--out DIR]
//
// Lanes: GitHub Actions (workflow eas-store-ios on the xcode-27 image, free on this public repo, but the preview image can
// queue) and Codemagic (workflow eas-store-ios, Mac mini M2, free 500 min/month; the account of the kit folder, see README).
// auto: GitHub first; a job no runner picked up within --github-queue-min minutes is cancelled and Codemagic takes over.
// The app (git-tracked + untracked-not-ignored files) travels encrypted (AES-256-GCM, a fresh key per call) as a temporary
// release asset "store-<time>", deleted once the build has fetched it; the GitHub repo secrets STORE_KEY and EXPO_TOKEN
// exist only during the run. Exit: 0 built and submitted, 1 the build or the submission failed, 2 error before a build ran.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { cacheKeyHex, codemagic, codemagicConfigs, makeLog, seal, sleep, tarBin } from './app-qa-lib.mjs';

const REPO = process.env.MOBILE_QA_REPO || 'Kasher07/mobile-qa';
const ACCOUNT = process.env.MOBILE_QA_ACCOUNT || 'Kasher07';
const log = makeLog('store-ios');

export function parseArgs(argv) {
  const o = { app: null, profile: 'production', lane: 'auto', githubQueueMin: 15, xcode: '27.1', out: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--app') o.app = argv[++i];
    else if (a === '--profile') o.profile = argv[++i];
    else if (a === '--lane') o.lane = argv[++i];
    else if (a === '--github-queue-min') o.githubQueueMin = Number(argv[++i]);
    else if (a === '--xcode') o.xcode = argv[++i];
    else if (a === '--out') o.out = argv[++i];
    else throw new Error('unknown option ' + a);
  }
  if (!o.app) throw new Error('--app <expo project dir> is required');
  if (!/^(auto|github|codemagic)$/.test(o.lane)) throw new Error('--lane must be auto, github or codemagic');
  if (!/^[a-z0-9-]+$/.test(o.profile)) throw new Error('bad --profile');
  if (!/^\d+(\.\d+){0,2}$/.test(o.xcode)) throw new Error('bad --xcode');
  if (!(o.githubQueueMin > 0)) throw new Error('--github-queue-min must be a positive number');
  return o;
}

/** Free Codemagic minutes left this period, from GET /user (billing.usage, seconds); null when the answer has no usage. */
export function codemagicMinutesLeft(user) {
  const u = user?.billing?.usage;
  const used = u?.currentPeriod?.buildTime?.mac_mini_m2_free;
  const limit = u?.freeLimit?.buildTime;
  if (!Number.isFinite(used) || !Number.isFinite(limit)) return null;
  return Math.floor((limit - used) / 60);
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  const expo = process.env.EXPO_TOKEN;
  if (!expo) throw new Error('EXPO_TOKEN is not set (the Expo account token of the app)');
  const appDir = path.resolve(o.app);
  const outDir = path.resolve(o.out || fs.mkdtempSync(path.join(os.tmpdir(), 'store-ios-out-')));
  fs.mkdirSync(outDir, { recursive: true });
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'store-ios-'));
  const env = { ...process.env, GH_TOKEN: execFileSync('gh', ['auth', 'token', '--user', ACCOUNT], { encoding: 'utf8' }).trim() };
  const gh = (args, input) => execFileSync('gh', args, { env, encoding: 'utf8', input, stdio: [input == null ? 'ignore' : 'pipe', 'pipe', 'pipe'] });

  const files = execFileSync('git', ['ls-files', '-co', '--exclude-standard'], { cwd: appDir, encoding: 'utf8' }).split('\n').filter((f) => f && fs.existsSync(path.join(appDir, f)));
  fs.writeFileSync(path.join(work, 'list.txt'), files.join('\n'));
  execFileSync(tarBin, ['-czf', path.join(work, 'app.tgz'), '-T', path.join(work, 'list.txt')], { cwd: appDir });
  const key = randomBytes(32);
  fs.writeFileSync(path.join(work, 'app.tgz.enc'), seal(key, fs.readFileSync(path.join(work, 'app.tgz'))));
  fs.rmSync(path.join(work, 'app.tgz'));
  log(files.length + ' files packed');
  const tag = 'store-' + new Date().toISOString().replace(/\D/g, '').slice(0, 14) + '-' + randomBytes(2).toString('hex');
  gh(['release', 'create', tag, path.join(work, 'app.tgz.enc'), '-R', REPO, '--title', tag + ' (temporary)', '--notes', 'temporary encrypted input of a store build', '--prerelease']);
  let released = false;
  const dropRelease = () => { if (released) return; released = true; try { gh(['release', 'delete', tag, '-R', REPO, '--yes', '--cleanup-tag']); log('release deleted'); } catch { log('WARNING: could not delete release ' + tag); } };
  const secrets = [];
  let result = 'error';
  try {
    let lane = o.lane === 'codemagic' ? 'codemagic' : 'github';
    if (lane === 'github') {
      gh(['secret', 'set', 'STORE_KEY', '-R', REPO], key.toString('hex')); secrets.push('STORE_KEY');
      gh(['secret', 'set', 'EXPO_TOKEN', '-R', REPO], expo); secrets.push('EXPO_TOKEN');
      // The long-lived key of the sealed compile cache (same value every call, shared with app-qa, so it is not deleted afterwards).
      try { gh(['secret', 'set', 'APP_QA_CACHE_KEY', '-R', REPO], cacheKeyHex()); } catch { log('WARNING: could not set APP_QA_CACHE_KEY: the store build runs without the compile cache'); }
      gh(['workflow', 'run', 'eas-store-ios.yml', '-R', REPO, '-f', 'asset_tag=' + tag, '-f', 'xcode=' + o.xcode, '-f', 'profile=' + o.profile]);
      let id = null;
      for (let i = 0; i < 24 && !id; i++) {
        await sleep(5000);
        id = JSON.parse(gh(['run', 'list', '-R', REPO, '--workflow', 'eas-store-ios.yml', '--limit', '10', '--json', 'databaseId,displayTitle'])).find((r) => r.displayTitle.includes(tag))?.databaseId;
      }
      if (!id) throw new Error('the GitHub run did not appear');
      log('GitHub run https://github.com/' + REPO + '/actions/runs/' + id);
      const t0 = Date.now();
      let last = '';
      for (;;) {
        await sleep(30000);
        let run;
        try { run = JSON.parse(gh(['run', 'view', String(id), '-R', REPO, '--json', 'status,conclusion,jobs'])); } catch { continue; }
        const steps = run.jobs[0]?.steps || [];
        const line = run.status + (steps.length ? ' :: ' + steps.filter((s) => s.status !== 'pending').map((s) => s.name + ':' + (s.conclusion || s.status)).slice(-2).join(' | ') : '');
        if (line !== last) { log(line); last = line; }
        if (steps.some((s) => /Fetch and decrypt/.test(s.name) && s.status === 'completed')) dropRelease();
        if (run.status === 'queued' && !steps.length && Date.now() - t0 > o.githubQueueMin * 60000) {
          if (o.lane === 'github') continue;
          log('no GitHub runner after ' + o.githubQueueMin + ' min: cancelled, Codemagic takes over');
          try { gh(['run', 'cancel', String(id), '-R', REPO]); } catch {}
          lane = 'codemagic';
          break;
        }
        if (run.status === 'completed') {
          result = run.conclusion === 'success' ? 'ok' : 'failed';
          log('GitHub: ' + run.conclusion);
          try {
            gh(['run', 'download', String(id), '-R', REPO, '-n', 'sealed-logs', '-D', work]);
            execFileSync(process.execPath, [path.join(import.meta.dirname, '..', 'runner', 'app-crypt.mjs'), 'open', path.join(work, 'logs.enc'), path.join(work, 'logs.tgz')], { env: { ...process.env, APP_QA_KEY: key.toString('hex') }, stdio: 'ignore' });
            execFileSync(tarBin, ['-xzf', path.join(work, 'logs.tgz'), '-C', outDir]);
            log('logs: ' + outDir);
          } catch { log('WARNING: the sealed logs did not come back'); }
          break;
        }
      }
    }
    if (lane === 'codemagic') {
      const conf = codemagicConfigs()[0];
      if (!conf) throw new Error('no Codemagic account configured (README: App QA, codemagic.json + codemagic.token)');
      const cm = codemagic({ ...conf, workflowId: 'eas-store-ios' }, log);
      const left = codemagicMinutesLeft((await cm.api('GET', '/user')).user);
      log('Codemagic ' + conf.label + ': ' + (left ?? '?') + ' free minutes left');
      if (left != null && left < 90) throw new Error('Codemagic has ' + left + ' free minutes left, a store build may need 90');
      const id = await cm.start({ ASSET_TAG: tag, APP_QA_KEY: key.toString('hex'), EXPO_TOKEN: expo, PROFILE: o.profile });
      log('Codemagic build https://codemagic.io/app/' + conf.appId + '/build/' + id);
      let last = '';
      for (;;) {
        await sleep(30000);
        let b;
        try { b = (await cm.api('GET', '/builds/' + id)).build; } catch { continue; }
        const acts = b.buildActions || [];
        const cur = acts.filter((s) => s.status && s.status !== 'skipped').slice(-1)[0];
        const line = b.status + (cur ? ' :: ' + cur.name + ':' + cur.status : '');
        if (line !== last) { log(line); last = line; }
        if (acts.some((s) => /Fetch and decrypt/.test(s.name) && s.status === 'success')) dropRelease();
        if (['finished', 'failed', 'canceled', 'timeout', 'skipped'].includes(b.status)) {
          result = b.status === 'finished' ? 'ok' : 'failed';
          for (const s of acts) if (s.status === 'failed' && s.logUrl) {
            try { fs.writeFileSync(path.join(outDir, 'codemagic-' + s.name.replace(/\W+/g, '-') + '.log'), await (await fetch(s.logUrl)).text()); } catch {}
          }
          log('Codemagic: ' + b.status + (result === 'failed' ? ' (step logs in ' + outDir + ')' : ''));
          break;
        }
      }
    }
  } finally {
    dropRelease();
    for (const s of secrets) { try { gh(['secret', 'delete', s, '-R', REPO]); } catch { log('WARNING: could not delete secret ' + s); } }
    fs.rmSync(work, { recursive: true, force: true });
  }
  log(result === 'ok' ? 'built and submitted to App Store Connect (TestFlight)' : 'store build failed');
  process.exitCode = result === 'ok' ? 0 : 1;
}

if (process.argv[1]?.endsWith('store-ios.mjs')) {
  main().catch((e) => { log('error: ' + e.message); process.exitCode = 2; });
}
