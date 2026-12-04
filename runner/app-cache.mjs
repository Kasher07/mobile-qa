// Sealed compile cache. The repo is public and the app private, so a compile cache (ccache objects, Gradle build cache: the
// app's compiled code) is stored only AES-256-GCM sealed with APP_QA_CACHE_KEY, a key that lives on the caller's machine
// (kit folder, app-qa-cache.key) and in a repo secret; actions/cache only ever sees the sealed file.
//   seal  <file> <base> <rel>...   tar the existing <base>/<rel> paths, seal them into <file>
//   open  <file> <base>            unseal <file> and unpack it into <base>; a missing file, no key or a file that does not
//                                  open (other key, damaged) is a cold start (exit 0), never a failed build
//   props <Podfile.properties.json>  set "apple.ccacheEnabled": "true" (React Native's ccache wrappers, set after prebuild)
//   wrap  <react-native/scripts/xcode> <ccache path>  make React Native's compiler wrappers call ccache by its path
//   conf  <ccache.conf> key=value...  set keys in ccache's config file (iOS: React Native's scripts/xcode/ccache.conf, because Xcode starts
//                                  the compiler wrappers WITHOUT the job's CCACHE_* environment: a cold cache dir was seen in run 1)
// Format: 'AQC1' | IV(12) | ciphertext | GCM tag(16): streamed, so a cache of a few hundred MB needs no big buffer.
// Nothing is unpacked before the tag has been checked.
import { spawn } from 'node:child_process';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';

const MAGIC = Buffer.from('AQC1');
const KEY_RE = /^[0-9a-f]{64}$/;
export const keyFromEnv = (env = process.env) => (KEY_RE.test(env.APP_QA_CACHE_KEY || '') ? Buffer.from(env.APP_QA_CACHE_KEY, 'hex') : null);

// okCodes: GNU tar exits 1 for "file changed as we read it" (a build process still writing): the archive is complete enough for a cache.
const tarProc = (args, cwd, stdio, okCodes = [0]) => {
  const p = spawn('tar', args, { cwd, stdio });
  const done = new Promise((ok, fail) => { p.on('error', fail); p.on('close', (c) => (okCodes.includes(c) ? ok() : fail(new Error('tar ' + args[0] + ' exit ' + c)))); });
  return { p, done };
};

/**
 * A digest of what is in the cache paths: every file's relative path and size, without ccache's counters (`stats`) and temp dir.
 * The seal step compares it with the one taken right after the cache was opened: an unchanged cache is not saved again (every
 * run saved a new ~0.4 GB entry under its own key, and the repo's 10 GB cache limit was reached after a few runs).
 */
export function digestTree(base, rels) {
  const lines = [];
  const walk = (rel) => {
    const abs = path.join(base, rel);
    let st; try { st = fs.lstatSync(abs); } catch { return; }
    if (st.isDirectory()) {
      if (path.basename(rel) === 'tmp') return;
      for (const n of fs.readdirSync(abs).sort()) walk(rel + '/' + n);
    } else if (!/^(stats|stats\.lock)$/.test(path.basename(rel))) lines.push(rel + ':' + st.size);
  };
  for (const r of rels) walk(r.replace(/\\/g, '/'));
  return createHash('sha256').update(lines.join('\n')).digest('hex');
}

/** Seals the existing paths <base>/<rel> into file. Returns the sealed size in bytes (0 when none of the paths exist). */
export async function sealCache(key, file, base, rels, progress = null) {
  const present = rels.filter((r) => fs.existsSync(path.join(base, r)));
  if (!present.length) return 0;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
  const out = fs.createWriteStream(file);
  out.write(Buffer.concat([MAGIC, iv]));
  const t = tarProc(['-czf', '-', ...present], base, ['ignore', 'pipe', 'inherit'], [0, 1]);
  if (progress) { let n = 0; t.p.stdout.on('data', (b) => { n += b.length; progress(n); }); }
  await Promise.all([pipeline(t.p.stdout, c, out, { end: false }), t.done]);
  await new Promise((ok, fail) => out.end(c.getAuthTag(), (e) => (e ? fail(e) : ok())));
  return fs.statSync(file).size;
}

/** Unseals file into base. Returns 'opened', or the reason for a cold start: 'missing', 'bad' (not openable). Throws only on tar/IO errors after a good tag. */
export async function openCache(key, file, base) {
  if (!fs.existsSync(file)) return 'missing';
  const size = fs.statSync(file).size;
  if (size < MAGIC.length + 12 + 16) return 'bad';
  const fd = fs.openSync(file, 'r');
  const head = Buffer.alloc(MAGIC.length + 12); const tag = Buffer.alloc(16);
  fs.readSync(fd, head, 0, head.length, 0); fs.readSync(fd, tag, 0, 16, size - 16); fs.closeSync(fd);
  if (!head.subarray(0, MAGIC.length).equals(MAGIC)) return 'bad';
  const d = createDecipheriv('aes-256-gcm', key, head.subarray(MAGIC.length), { authTagLength: 16 });
  d.setAuthTag(tag);
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'aqc-')), 'cache.tgz');
  try {
    try { await pipeline(fs.createReadStream(file, { start: head.length, end: size - 17 }), d, fs.createWriteStream(tmp)); } catch { return 'bad'; }
    fs.mkdirSync(base, { recursive: true });
    const t = tarProc(['-xzf', '-'], base, ['pipe', 'inherit', 'inherit']);
    await Promise.all([pipeline(fs.createReadStream(tmp), t.p.stdin), t.done]);
    return 'opened';
  } finally { fs.rmSync(path.dirname(tmp), { recursive: true, force: true }); }
}

/** Podfile.properties.json after expo prebuild: switches on the ccache wrappers of React Native's pods (the app's app.json stays untouched). */
export function setCcacheProp(file) {
  let j = {};
  try { j = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* prebuild writes none: start one */ }
  j['apple.ccacheEnabled'] = 'true';
  fs.writeFileSync(file, JSON.stringify(j, null, 2) + '\n');
  return j;
}

/**
 * React Native's scripts/xcode/ccache-clang(++).sh end in `exec $CCACHE_BINARY clang "$@"`. CCACHE_BINARY is a build setting that
 * the pods set, but Xcode does not hand it to the compiler wrapper (run 2: 999 wrapper calls, an empty cache): the line ran
 * `exec clang` and no compile went through ccache. This writes the ccache path into both scripts of the runner's copy.
 * Returns the number of scripts changed.
 */
export function wrapCcache(scriptsDir, ccacheBin) {
  let n = 0;
  for (const f of ['ccache-clang.sh', 'ccache-clang++.sh']) {
    const p = path.join(scriptsDir, f);
    const t = fs.readFileSync(p, 'utf8');
    if (!/exec \$CCACHE_BINARY /.test(t)) throw new Error(f + ' has no "exec $CCACHE_BINARY" line (React Native changed it?)');
    fs.writeFileSync(p, t.replace(/exec \$CCACHE_BINARY /g, () => 'exec "' + ccacheBin + '" '));
    n++;
  }
  return n;
}

/** Sets key = value lines in a ccache config file (an existing key is replaced, others are kept). Returns the new text. */
export function setConfKeys(file, pairs) {
  let lines = [];
  try { lines = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n').split('\n'); } catch { /* new file */ }
  const keys = pairs.map((p) => {
    const i = p.indexOf('=');
    if (i < 1 || !/^[a-z_]+$/.test(p.slice(0, i))) throw new Error('bad ccache setting: ' + p);
    return [p.slice(0, i), p.slice(i + 1)];
  });
  lines = lines.filter((l) => !keys.some(([k]) => new RegExp('^\\s*' + k + '\\s*=').test(l)) && l !== '');
  for (const [k, v] of keys) lines.push(k + ' = ' + v);
  const text = lines.join('\n') + '\n';
  fs.writeFileSync(file, text);
  return text;
}

async function main(argv) {
  const [mode, ...a] = argv;
  if (mode === 'props') { setCcacheProp(a[0]); console.log('apple.ccacheEnabled set in ' + path.basename(a[0])); return 0; }
  if (mode === 'snap') { fs.writeFileSync(a[0], digestTree(a[1], a.slice(2)) + '\n'); console.log('compile cache snapshot taken'); return 0; }
  if (mode === 'wrap') { console.log('ccache wrappers now call ' + a[1] + ' (' + wrapCcache(a[0], a[1]) + ' scripts)'); return 0; }
  if (mode === 'conf') { setConfKeys(a[0], a.slice(1)); console.log('ccache config set in ' + path.basename(a[0]) + ': ' + a.slice(1).map((p) => p.split('=')[0]).join(', ')); return 0; }
  if (!['seal', 'open'].includes(mode)) throw new Error('usage: app-cache.mjs seal <file> <base> <rel>... | open <file> <base> | props <file> | conf <file> key=value... | wrap <scriptsDir> <ccache> | snap <file> <base> <rel>...');
  const key = keyFromEnv();
  if (!key) { console.log('compile cache: no APP_QA_CACHE_KEY, skipped'); return 0; }
  const t0 = Date.now();
  // A cache is only a speed-up: whatever goes wrong (a hang seen in run 3 of the measurements, 20 minutes in the seal step), the
  // step ends after APP_CACHE_TIMEOUT_S (default 600) and the build result stands; progress lines show where it stood.
  const limit = Number(process.env.APP_CACHE_TIMEOUT_S) || 600;
  setTimeout(() => { console.error('compile cache ' + mode + ' timed out after ' + limit + ' s'); process.exit(3); }, limit * 1000).unref();
  if (mode === 'seal') {
    // APP_CACHE_SNAPSHOT: the file written by `snap` right after `open`. Nothing new since = nothing to save: the sealed file is
    // removed so that the cache action finds no path and stores no new entry.
    const snapFile = process.env.APP_CACHE_SNAPSHOT;
    if (snapFile && fs.existsSync(snapFile) && fs.readFileSync(snapFile, 'utf8').trim() === digestTree(a[1], a.slice(2))) {
      fs.rmSync(a[0], { force: true });
      console.log('compile cache unchanged since it was opened: not saved again');
      return 0;
    }
    let last = 0;
    const n = await sealCache(key, a[0], a[1], a.slice(2), (bytes) => { if (Date.now() - last > 15000) { last = Date.now(); console.log('  sealing: ' + Math.round(bytes / 1048576) + ' MB packed after ' + Math.round((Date.now() - t0) / 1000) + ' s'); } });
    console.log('compile cache sealed: ' + n + ' bytes in ' + Math.round((Date.now() - t0) / 1000) + ' s');
  } else {
    const r = await openCache(key, a[0], a[1]);
    console.log('compile cache ' + (r === 'opened' ? 'opened in ' + Math.round((Date.now() - t0) / 1000) + ' s' : r === 'missing' ? 'not found: cold build' : 'could not be opened (other key or damaged): cold build'));
  }
  return 0;
}
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) main(process.argv.slice(2)).then((c) => process.exit(c), (e) => { console.error(String(e.message || e)); process.exit(1); });
