#!/usr/bin/env node
// Background iOS results can finish out of order, so only a passing run with a matching base can advance an incremental snapshot.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { accountForBuild, codemagic, codemagicConfigs, makeLog, openArtifacts, summarize } from './app-qa-lib.mjs';
import { writeIosResult } from './app-qa-ios-results.mjs';
import { clearPendingIos, moveLastPass } from './app-qa-select.mjs';
import { storeShell } from './app-qa-shell.mjs';

const stateFile = process.argv[2];
const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
fs.rmSync(stateFile, { force: true });
const key = Buffer.from(st.keyHex, 'hex');
fs.mkdirSync(st.outDir, { recursive: true });
const logFile = path.join(st.outDir, 'ios-background.log');
const log = makeLog('app-qa ios', logFile);
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'app-qa-ios-'));
let releaseGone = false;
// Android and Codemagic share the release until both consumers finish fetching their inputs.
const ghDone = () => !st.ghDoneFile || fs.existsSync(st.ghDoneFile);
function deleteRelease() {
  if (releaseGone || !ghDone()) return;
  try {
    // A detached process has no console, but gh still needs working streams.
    const run = (args, env) => execFileSync('gh', args, { env, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const token = run(['auth', 'token', '--user', st.account]).trim();
    run(['release', 'delete', st.tag, '-R', st.repo, '--cleanup-tag', '-y'], { ...process.env, GH_TOKEN: token });
    releaseGone = true;
    log('release deleted');
  } catch (e) {
    const why = String(e.stderr || e.message).split('\n')[0].slice(0, 200);
    if (/not found|404/i.test(why)) { releaseGone = true; return; }
    log('could not delete the release yet (' + why + ')');
  }
}

let ok = false;
let lines = [];
try {
  // Only unlabelled state defaults to account one. A different account's token cannot access the build.
  const conf = accountForBuild(codemagicConfigs(), st);
  log('polling Codemagic account ' + conf.label);
  const cm = codemagic(conf, log);
  const build = await cm.wait(st.buildId, { onFetched: deleteRelease });
  await cm.download(build, work, st.outDir);
  openArtifacts({ outDir: st.outDir, key, work, log, onApp: (platform, tgz) => {
    const kept = st.shellKey && !st.reused ? storeShell(st.appId, platform, st.shellKey, tgz) : null;
    if (kept) log(platform + ': build kept for JS-only runs');
  } });
  ok = summarize({ outDir: st.outDir, platform: 'ios', shards: st.shards, log });
  if (ok && st.snapshot && !moveLastPass(st.appId, 'ios', st.snapshot, st.baseHash)) log('last pass not moved: it is no longer the base this run was planned against (another run moved it or an earlier run did not pass)');
} catch (e) {
  log('error: ' + e.message);
} finally {
  clearPendingIos(st.appId, st.rid ?? null);
  try { lines = fs.readFileSync(logFile, 'utf8').split('\n').filter((l) => /ios\/(light|dark)|no results|error/.test(l)); } catch { /* none */ }
  writeIosResult(st.appId, st.rid || path.basename(st.outDir), { at: new Date().toISOString(), ok, outDir: st.outDir, flows: st.shards, lines });
  log('iOS ' + (ok ? 'passed' : 'FAILED') + ' (results: ' + st.outDir + ')');
  fs.rmSync(work, { recursive: true, force: true });
  // The next sweep handles releases left behind if the caller exits without signalling.
  for (let i = 0; i < 120 && !releaseGone; i++) {
    deleteRelease();
    if (!releaseGone) await new Promise((r) => setTimeout(r, 15000));
  }
  if (st.ghDoneFile) fs.rmSync(st.ghDoneFile, { force: true });
  // Keep the five newest iOS result folders (screenshots are a few MB each).
  try {
    const dir = path.dirname(st.outDir);
    const old = fs.readdirSync(dir).map((n) => ({ n, t: fs.statSync(path.join(dir, n)).mtimeMs })).sort((a, b) => b.t - a.t).slice(5);
    for (const o of old) fs.rmSync(path.join(dir, o.n), { recursive: true, force: true });
  } catch { /* nothing to prune */ }
}
