// Safari on the iOS Simulator: safaridriver (WebDriver) navigates and scrolls, simctl screenshots the whole
// device screen (Safari bars and notch included). Falls back to simctl openurl + one screenshot if WebDriver fails.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { loadPrivateJob, installPrivateLogging, toWebDriverCookies, cookieTargetOk } from './private.mjs';
import { settleProbe, waitSettled } from './lib.mjs';
import { loadRunnerFlows } from './flows.mjs';
import { runFlowIos } from './flows-ios.mjs';
import { readUrls, slug, probe, sleep, writeResults, maxSegments, newPage, segmentPlan, saveResults, JOB_BUDGET_MS } from './lib.mjs';

const STARTED = Date.now();

const OUT = path.resolve('out/ios');
fs.mkdirSync(OUT, { recursive: true });
// Private run (qa-agent site): sealed job with the session cookies; the log keeps page numbers only.
const PRIV = loadPrivateJob();
if (PRIV) installPrivateLogging(PRIV, process.env, 'ios');
const urls = PRIV ? PRIV.urls : readUrls();
// Flows (scripted steps): public = the FLOWS workflow input, private = inside the sealed job. Null when this run has none.
const FLOWS = loadRunnerFlows({ publicJson: PRIV ? '' : process.env.FLOWS, privateDoc: PRIV && PRIV.flows, base: PRIV && PRIV.base });
const MAX_SEG = maxSegments();
const run = (cmd, args, opts) =>
  execFileSync(cmd, args, Object.assign({ encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'pipe'] }, opts));
const results = { platform: 'ios', device: null, browser: null, mode: null, notes: [], pages: [] };
const note = (s) => {
  console.log(s);
  results.notes.push(s);
};

function rankDevices() {
  const j = JSON.parse(run('xcrun', ['simctl', 'list', 'devices', 'available', '-j']));
  const want = (process.env.IOS_DEVICE || '').trim();
  const list = [];
  for (const [rt, devs] of Object.entries(j.devices)) {
    const m = rt.match(/iOS-(\d+)-(\d+)/);
    if (!m) continue;
    const ver = Number(m[1]) * 100 + Number(m[2]);
    for (const d of devs) {
      if (d.isAvailable === false) continue;
      const fit = want ? d.name === want : /^iPhone \d+$/.test(d.name);
      if (!fit) continue;
      list.push({ name: d.name, udid: d.udid, runtime: 'iOS ' + m[1] + '.' + m[2], score: ver * 1000 + Number((d.name.match(/\d+/) || [0])[0]) });
    }
  }
  if (!list.length) {
    const names = [...new Set(Object.values(j.devices).flat().filter((d) => /^iPhone/.test(d.name)).map((d) => d.name))];
    throw new Error('no iOS simulator matches "' + (want || 'iPhone NN') + '"; available: ' + names.join(', '));
  }
  return list.sort((a, b) => b.score - a.score);
}

function boot(d) {
  // Let the simulator raise the on-screen keyboard (it stays hidden while a hardware keyboard is "connected").
  try {
    run('defaults', ['write', 'com.apple.iphonesimulator', 'ConnectHardwareKeyboard', '-bool', 'false']);
  } catch {}
  try {
    run('xcrun', ['simctl', 'boot', d.udid]);
  } catch (e) {
    if (!/Booted/.test(String(e.stderr))) throw e;
  }
  run('xcrun', ['simctl', 'bootstatus', d.udid, '-b'], { timeout: 600000 });
  try {
    run('xcrun', ['simctl', 'status_bar', d.udid, 'override', '--time', '9:41', '--batteryState', 'charged', '--batteryLevel', '100', '--cellularBars', '4', '--wifiBars', '3']);
  } catch {}
}

const candidates = rankDevices();
let dev = candidates[0];

let shotsTaken = 0;
function shot(file) {
  const p = path.join(OUT, file);
  // execFileSync blocks the event loop: a hung simctl must end by itself, never hold the job. The FIRST simctl call after boot can take
  // over a minute on a hosted Mac (a 30 s limit ended in ETIMEDOUT at the first screenshot): 90 s for the first, 45 s for the rest,
  // and one retry that is written in the notes.
  const limit = shotsTaken === 0 ? 90000 : 45000;
  for (let attempt = 1; ; attempt++) {
    try {
      run('xcrun', ['simctl', 'io', dev.udid, 'screenshot', '--type=jpeg', p], { timeout: limit, killSignal: 'SIGKILL' });
      break;
    } catch (e) {
      if (attempt >= 2 || !/ETIMEDOUT|timed out/i.test(String(e.code) + String(e.message))) throw e;
      note('screenshot: simctl did not answer in ' + limit / 1000 + ' s, retried once');
    }
  }
  shotsTaken++;
  try {
    run('sips', ['-Z', '1600', '-s', 'formatOptions', '72', p], { timeout: 20000, killSignal: 'SIGKILL' });
  } catch {}
  return file;
}

// Safari's first-run tips (iOS 26: "View Bookmarks, Share Menu, and Open Tabs") cover the page; AXe reads the
// accessibility tree and taps the tip's Close button. Only buttons near a tip text are tapped, never page content.
let axe = null;
try {
  run('sh', ['-c', 'command -v axe']);
  axe = 'axe';
} catch {
  console.log('AXe not installed: Safari tips may stay on screen');
}
const TIP_TEXT = /View Bookmarks|You can (now|change this)|Safari settings|Try it out|New in Safari/i;
const CLOSE_LABEL = /^(Close|Dismiss|Not Now|OK|Continue|Done)$/i;
let treeSaved = false;
function uiNodes() {
  const raw = JSON.parse(run('axe', ['describe-ui', '--udid', dev.udid]));
  if (!treeSaved) {
    fs.writeFileSync(path.join(OUT, 'ui-tree.json'), JSON.stringify(raw, null, 1));
    treeSaved = true;
  }
  const nodes = [];
  const walk = (o) => {
    if (Array.isArray(o)) return o.forEach(walk);
    if (!o || typeof o !== 'object') return;
    const label = o.AXLabel || o.label || o.AXValue || '';
    const f = o.frame || o.AXFrame;
    if (label && f && typeof f === 'object') nodes.push({ label: String(label), type: String(o.type || o.role || ''), x: f.x, y: f.y, w: f.width, h: f.height });
    for (const v of Object.values(o)) if (v && typeof v === 'object') walk(v);
  };
  walk(raw);
  return nodes;
}
async function dismissTips() {
  if (!axe) return;
  for (let round = 0; round < 3; round++) {
    let nodes;
    try {
      nodes = uiNodes();
    } catch (e) {
      console.log('describe-ui failed: ' + String(e.stderr || e).slice(0, 200));
      return;
    }
    const tip = nodes.find((n) => TIP_TEXT.test(n.label));
    if (!tip) return;
    const btn = nodes
      .filter((n) => CLOSE_LABEL.test(n.label.trim()) && /button/i.test(n.type) && Math.abs(n.y - tip.y) < 400)
      .sort((a, b) => Math.abs(a.y - tip.y) - Math.abs(b.y - tip.y))[0];
    if (!btn) {
      console.log('tip found but no close button: ' + tip.label.slice(0, 80));
      return;
    }
    console.log('closing Safari tip "' + tip.label.slice(0, 60) + '" via ' + btn.label);
    try {
      run('axe', ['tap', '-x', String(Math.round(btn.x + btn.w / 2)), '-y', String(Math.round(btn.y + btn.h / 2)), '--udid', dev.udid]);
    } catch (e) {
      console.log('tap failed: ' + String(e.stderr || e).slice(0, 200));
      return;
    }
    await sleep(800);
  }
}

let sid = null;
let driver = null;
async function wd(method, p, body, attempt = 0, timeoutMs = 120000) {
  let r;
  try {
    r = await fetch('http://127.0.0.1:4444' + p, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    // safaridriver drops a connection now and then ("fetch failed"): retry the same command twice.
    if (attempt < 2 && !/aborted|timeout/i.test(String(e.name) + String(e.message))) {
      await sleep(2000);
      return wd(method, p, body, attempt + 1, timeoutMs);
    }
    throw new Error('webdriver ' + method + ' ' + p.replace(/\/session\/[^/]+/, '') + ': ' + ((e.cause && e.cause.code) || e.message));
  }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(method + ' ' + p + ' ' + r.status + ' ' + JSON.stringify(j).slice(0, 300));
  return j.value;
}
const exec = (script, args = []) => wd('POST', '/session/' + sid + '/execute/sync', { script, args });

// Creating a Safari session on a busy macOS runner can take more than 4 minutes (seen 2026-11-18). A shorter client
// timeout abandons a session safaridriver is still pairing, and the retry then fails with "already paired": so wait up
// to 7 minutes, and between rounds kill safaridriver and Safari so nothing half-paired is left.
const SESSION_TIMEOUT_MS = 7 * 60000;
let iosInfraStage = null;
async function startDriver() {
  try {
    run('sudo', ['safaridriver', '--enable']);
  } catch (e) {
    note('safaridriver --enable failed: ' + String(e.stderr || e).slice(0, 200));
  }
  const caps = { browserName: 'safari', platformName: 'iOS', 'safari:useSimulator': true, 'safari:deviceUDID': dev.udid };
  // safaridriver gives up after ~40 s when Safari is slow to start ("timed out while connecting to a Safari
  // instance"): launch Safari once first so its cold start is paid before the session, and allow 4 rounds.
  for (let round = 1; round <= 4; round++) {
    if (driver) driver.kill();
    try {
      run('xcrun', ['simctl', 'launch', dev.udid, 'com.apple.mobilesafari'], { timeout: 120000 });
      await sleep(round === 1 ? 10000 : 20000);
    } catch (e) {
      note('Safari pre-launch failed: ' + String(e.stderr || e.message).slice(0, 120));
      iosInfraStage = 'safari-launch';
      return false;
    }
    try {
      run('xcrun', ['simctl', 'terminate', dev.udid, 'com.apple.mobilesafari']);
    } catch {}
    driver = spawn('safaridriver', ['-p', '4444'], { stdio: PRIV ? 'ignore' : 'inherit' });
    for (let i = 0; i < 40; i++) {
      try {
        if ((await fetch('http://127.0.0.1:4444/status')).ok) break;
      } catch {}
      await sleep(500);
    }
    const t0 = Date.now();
    try {
      const v = await wd('POST', '/session', { capabilities: { alwaysMatch: caps } }, 2, SESSION_TIMEOUT_MS);
      sid = v.sessionId;
      await wd('POST', '/session/' + sid + '/timeouts', { pageLoad: 60000, script: 30000 }).catch(() => {});
      iosInfraStage = null;
      console.log('webdriver session ok (round ' + round + ', ' + Math.round((Date.now() - t0) / 1000) + ' s)');
      return true;
    } catch (e) {
      iosInfraStage = 'webdriver-session';
      note('session round ' + round + ' failed after ' + Math.round((Date.now() - t0) / 1000) + ' s: ' + e.message.slice(0, 200));
    }
    await sleep(10000);
  }
  if (driver) driver.kill();
  driver = null;
  return false;
}

// Close Safari's first-run tips before automation starts: a tap during a WebDriver session makes Safari show
// "Safari is Running an Automated Test" over the page. The dismissal persists, so the automated Safari opens clean.
// Taps happen only here, on a fixed neutral page, never on a page under test.
async function warmUp() {
  if (!axe || !(urls.length || FLOWS)) return;
  // Opening a network URL through simctl before SafariDriver starts can time out and leave the newly booted simulator
  // unable to launch Safari. Launch Safari without navigating, close its native first-run tip, then let WebDriver load
  // the requested page after the session is established.
  try {
    run('xcrun', ['simctl', 'launch', dev.udid, 'com.apple.mobilesafari'], { timeout: 120000 });
    await sleep(8000);
    for (let k = 0; k < 3; k++) {
      await dismissTips();
      await sleep(1000);
    }
    run('xcrun', ['simctl', 'terminate', dev.udid, 'com.apple.mobilesafari']);
    await sleep(1500);
  } catch (e) {
    note('Safari warm-up failed on ' + dev.name + ': ' + String(e.stderr || e.message || e).slice(0, 160));
  }
}
// Some runner images carry a simulator whose Safari never accepts automation (and even openurl fails): try the next
// best device before giving up (2026-11-18: the same UDID failed in two baselines while others worked).
let hasWd = false;
for (const [n, cand] of candidates.slice(0, 2).entries()) {
  if (n > 0 && Date.now() - STARTED > 15 * 60000) break; // no time left for a second simulator
  dev = cand;
  results.device = dev.name + ' / ' + dev.runtime;
  results.browser = 'Safari (' + dev.runtime + ')';
  console.log('device ' + results.device + ' ' + dev.udid);
  try {
    boot(dev);
  } catch (e) {
    iosInfraStage = 'boot';
    note('boot failed on ' + dev.name + ' ' + dev.udid + ': ' + String(e.stderr || e.message).slice(0, 160));
    continue;
  }
  iosInfraStage = null;
  await warmUp();
  if (process.env.IOS_MODE === 'openurl') {
    note('openurl mode requested: screenshots only, no page checks');
    break;
  }
  hasWd = await startDriver();
  if (hasWd) break;
  note('no WebDriver session on ' + dev.name + ' ' + dev.runtime + ' ' + dev.udid + (n < 2 ? ', trying the next simulator' : ''));
  if (driver) driver.kill();
  driver = null;
  if (n < Math.min(1, candidates.length - 1)) {
    try {
      run('xcrun', ['simctl', 'shutdown', dev.udid]);
    } catch {}
  }
}
results.mode = hasWd ? 'webdriver' : 'openurl';
if (!hasWd && process.env.IOS_MODE !== 'openurl') results.iosInfraStage = iosInfraStage || 'webdriver-session';
// Cookies go in through WebDriver "Add Cookie", which needs an open document on the site: a plain text file there, then
// every page is a fresh load. HttpOnly/Secure/__Host- cookies are added with no domain (host-only).
let cookieError = null;
if (PRIV) {
  if (!hasWd) cookieError = 'no WebDriver session: cookies cannot be set, nothing loaded';
  else {
    try {
      await wd('POST', '/session/' + sid + '/url', { url: PRIV.base + '/robots.txt' });
      await sleep(1500);
      // Cookies only go to the job's origin: a redirect elsewhere gets none and nothing signed-in is loaded.
      if (!cookieTargetOk(await wd('GET', '/session/' + sid + '/url'), PRIV.base)) cookieError = 'origin redirected, cookies not set';
      else {
        for (const c of toWebDriverCookies(PRIV)) await wd('POST', '/session/' + sid + '/cookie', { cookie: c });
        console.log('[private] cookies set: ' + PRIV.cookies.length);
      }
    } catch (e) {
      cookieError = 'cookie setup failed: ' + String(e.message).split('\n')[0].slice(0, 200);
    }
  }
  if (cookieError) note('private: ' + cookieError);
}
pages: for (const [i, url] of urls.entries()) {
  const name = PRIV ? 'p' + String(i + 1).padStart(2, '0') : slug(url, i);
  const cur = newPage(url, name);
  results.pages.push(cur);
  if (Date.now() - STARTED > JOB_BUDGET_MS) {
    cur.error = 'not checked: the job time budget was used by earlier pages';
    saveResults(OUT, results);
    continue;
  }
  console.log('[' + (i + 1) + '/' + urls.length + '] ' + (PRIV ? '' : url));
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      if (PRIV && cookieError) {
        cur.error = cookieError; // load nothing signed-in
        saveResults(OUT, results);
        continue pages;
      }
      if (hasWd) {
        await wd('POST', '/session/' + sid + '/url', { url });
        await sleep(2000);
        if (PRIV) {
          cur.settle = await waitSettled(() => exec('return (' + settleProbe.toString() + ')();'), sleep);
        }
        await exec('window.scrollTo(0, 0);');
        cur.probe = await exec('return (' + probe.toString() + ')();');
        for (let t = 0; t < 2 && cur.probe.challenge; t++) {
          await sleep(12000);
          cur.probe = await exec('return (' + probe.toString() + ')();');
        }
        cur.status = cur.probe.navStatus;
        if (!cur.status && !PRIV) {
          // Safari may not expose responseStatus: ask the server directly (same URL, from the runner).
          try {
            // Browser UA: some sites (Cloudflare bot rules, anti-scraping) answer 403 to a bare client.
            const ua = await exec('return navigator.userAgent;').catch(() => 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1');
            cur.status = (await fetch(url, { redirect: 'follow', headers: { 'user-agent': ua, accept: 'text/html' }, signal: AbortSignal.timeout(20000) })).status;
            cur.statusSource = 'server request from the runner';
          } catch (e) {
            const why = String((e.cause && e.cause.code) || e.message).slice(0, 120);
            // This request is only a hint for the status Safari does not expose. When Safari did load the page (it has
            // text), the runner's own request failing (timeout, EPIPE) says nothing about the page: a note, not an error.
            if ((cur.probe.textLen || 0) > 200) (cur.notes = cur.notes || []).push('status not known: the runner\'s own request failed (' + why + ') after Safari loaded the page');
            else cur.error = 'unreachable: ' + why;
          }
        }
        const vh = cur.probe.innerHeight || 700;
        const plan = segmentPlan(cur.probe.scrollHeight, vh, MAX_SEG);
        cur.segmentsNeeded = plan.needed;
        const segs = plan.count;
        for (let k = 0; k < segs; k++) {
          if (k > 0) await exec('window.scrollTo(0, arguments[0]);', [Math.round(k * vh * 0.9)]);
          await sleep(k === 0 ? 300 : 700);
          cur.shots.push(shot(name + '-' + String(k + 1).padStart(2, '0') + '.jpg'));
        }
      } else {
        try {
          run('xcrun', ['simctl', 'openurl', dev.udid, url]);
        } catch (e) {
          note('openurl failed once: ' + String(e.stderr || e.message).slice(0, 200));
          await sleep(5000);
          run('xcrun', ['simctl', 'openurl', dev.udid, url]);
        }
        await sleep(9000);
        cur.shots.push(shot(name + '-01.jpg'));
      }
    } catch (e) {
      // A cold Safari on a busy macOS runner sometimes hangs the first WebDriver command of a page until the client
      // timeout ("webdriver POST /url: ... aborted due to timeout") while the next try loads fine (Moc 2026-11-28: the
      // same sha was green in the run before). Retry such a page once from a fresh load before calling it an error.
      if (attempt === 0 && hasWd && !cur.shots.length && /^webdriver .*(abort|timeout)/i.test(String(e.message))) {
        note('page ' + (i + 1) + ': WebDriver timed out (' + String(e.message).slice(0, 80) + '), retried once');
        delete cur.probe;
        delete cur.error;
        cur.status = null;
        await sleep(5000);
        continue;
      }
      cur.error = String(e.message || e).split('\n')[0].slice(0, 300);
      try {
        cur.shots.push(shot(name + '-error.jpg'));
      } catch {}
    }
    break;
  }
  saveResults(OUT, results);
}
// Flows (scripted steps) run last, in the same Safari session, each starting with a fresh load of its start page.
if (FLOWS && FLOWS.noWrites) {
  // Write-protected session (KITQA_NO_WRITES=1): iOS cannot block requests, only a page-script guard with known holes, so no flow runs here.
  results.flows = [];
  results.flowsSkipped = 'flows were not run on iOS: this session is write-protected (KITQA_NO_WRITES=1) and Safari offers no request-level blocking; iOS did the plain page load-and-scroll screenshots only';
  note('flows not run on iOS (write-protected session)');
} else if (FLOWS) {
  results.flows = [];
  for (const [fi, flow] of FLOWS.flows.entries()) {
    console.log('[flow ' + (fi + 1) + '/' + FLOWS.flows.length + ']' + (PRIV ? '' : ' ' + flow.name));
    let r;
    try {
      if (Date.now() - STARTED > JOB_BUDGET_MS) throw new Error('not run: the job time budget was used up');
      if (!hasWd) throw new Error('no WebDriver session: flows need WebDriver');
      if (PRIV && cookieError) throw new Error(cookieError);
      await wd('POST', '/session/' + sid + '/url', { url: flow.start });
      // The guard goes in first thing; the 2 s wait and the settle check run after it.
      const afterStart = async () => {
        await sleep(2000);
        if (PRIV) await waitSettled(() => exec('return (' + settleProbe.toString() + ')();'), sleep);
      };
      const env = { wd, sid, exec, sleep, shot, outDir: OUT, allowWrites: flow.allowWrites, allowPost: flow.allowPost, afterStart };
      r = await runFlowIos(env, flow, { log: (s) => console.log(s), showLabels: !PRIV });
    } catch (e) {
      r = { name: flow.name, start: flow.startShown, status: 'failed', error: String((e && e.message) || e).split('\n')[0].slice(0, 300), steps: [], blocked: [], notes: [], shots: [], probe: null, guard: { active: false, how: 'not installed' }, allowWrites: flow.allowWrites || null, allowPost: flow.allowPost || [], postsAllowed: [], ms: 0 };
    }
    results.flows.push(r);
    saveResults(OUT, results);
  }
}
if (sid) await wd('DELETE', '/session/' + sid).catch(() => {});
if (driver) driver.kill();
writeResults(OUT, results);
