import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { lockHolder } from '../bin/app-qa-lib.mjs';

// The release of a call is the lock of the next one (sweepAndLock): APP_QA_KEY must be replaced before the release is
// deleted, or the next call's freshly set key is overwritten and its app cannot be decrypted (2026-11-27).
test('app-qa cleanup replaces APP_QA_KEY before it deletes the release (the lock)', () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, '..', 'bin', 'app-qa.mjs'), 'utf8');
  const body = src.slice(src.indexOf('function cleanup()'));
  const key = body.indexOf("setKey(randomBytes(32).toString('hex'))");
  const rel = body.indexOf("gh(['release', 'delete', tag");
  assert.ok(key > 0 && rel > 0, 'both steps found in cleanup');
  assert.ok(key < rel, 'the key is replaced first');
});

test('a foreground Codemagic run gives its release (the lock) back: only the background iOS hand-off keeps it', () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, '..', 'bin', 'app-qa.mjs'), 'utf8');
  const fg = src.slice(src.indexOf('if (cm && !iosBackground)'));
  const block = fg.slice(0, fg.indexOf('}'));
  assert.ok(block.includes('cm.wait('), 'foreground Codemagic block found');
  assert.ok(!/handedOff\s*=\s*true/.test(block), 'finishing in the foreground is not a hand-off');
  const assigns = [...src.matchAll(/handedOff\s*=\s*true/g)];
  assert.equal(assigns.length, 1, 'only the background spawn hands off');
  const bg = src.slice(src.indexOf('if (iosBackground) {'), src.indexOf('if (iosBackground) {') + 2500);
  assert.ok(/handedOff\s*=\s*true/.test(bg), 'the background spawn sets it');
  const body = src.slice(src.indexOf('function cleanup()'), src.indexOf('function cleanup()') + 3000);
  assert.match(body, /if \(!handedOff\) \{ try \{ gh\(\['release', 'delete', tag/);
});

test('lockHolder: the oldest live app-qa release holds the repo; background iOS and old releases do not count', () => {
  const now = Date.parse('2026-11-27T09:20:00Z');
  const r = (tagName, createdAt, name = tagName) => ({ tagName, createdAt, name });
  assert.equal(lockHolder([r('app-qa-b', '2026-11-27T09:19:46Z'), r('app-qa-a', '2026-11-27T09:19:37Z')], now), 'app-qa-a');
  assert.equal(lockHolder([r('app-qa-b', '2026-11-27T09:19:40Z'), r('app-qa-a', '2026-11-27T09:19:40Z')], now), 'app-qa-a'); // same second: tag order
  assert.equal(lockHolder([r('app-qa-a', '2026-11-27T09:10:00Z', 'app-qa-a ios-background'), r('app-qa-b', '2026-11-27T09:19:46Z')], now), 'app-qa-b');
  assert.equal(lockHolder([r('app-qa-old', '2026-11-27T05:00:00Z'), r('v1.0', '2026-11-27T09:00:00Z')], now), null);
  assert.equal(lockHolder([], now), null);
});

test('app-qa main takes the lock (release first) before it sets APP_QA_KEY', () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, '..', 'bin', 'app-qa.mjs'), 'utf8');
  const main = src.slice(src.indexOf('let code = 0;'));
  const lock = main.indexOf('await acquireLock(');
  const key = main.indexOf("setKey(key.toString('hex'))");
  assert.ok(lock > 0 && key > lock);
  assert.equal((src.match(/gh\(\['release', 'create'/g) || []).length, 1);
});

test('lockHolder ages a release by publishedAt: createdAt is the date of the commit it points at', () => {
  const now = Date.parse('2026-11-27T13:00:00Z');
  const rel = { tagName: 'app-qa-x', name: 'app-qa-x', createdAt: '2026-11-27T08:33:19Z', publishedAt: '2026-11-27T12:59:00Z' };
  assert.equal(lockHolder([rel], now), 'app-qa-x'); // published a minute ago on a 4.5-hour-old commit: live
  const early = { tagName: 'app-qa-z', name: 'app-qa-z', createdAt: '2026-11-27T12:00:00Z', publishedAt: '2026-11-27T12:58:00Z' };
  assert.equal(lockHolder([rel, early], now), 'app-qa-z'); // the earlier publish holds, whatever the commit dates say
  const src = fs.readFileSync(path.join(import.meta.dirname, '..', 'bin', 'app-qa.mjs'), 'utf8');
  assert.ok(!/ageMin\(x\.createdAt\)/.test(src), 'the leftover sweep never ages releases by createdAt');
});

test('the lock wait is a deadline of APP_QA_LOCK_WAIT_MIN (default 25), not 40 polls', () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, '..', 'bin', 'app-qa.mjs'), 'utf8');
  assert.match(src, /process\.env\.APP_QA_LOCK_WAIT_MIN \?\? 25/);
  assert.ok(!/attempt >= 40/.test(src));
});

test('cleanup replaces APP_QA_KEY only when this call set it and still holds the lock', () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, '..', 'bin', 'app-qa.mjs'), 'utf8');
  const body = src.slice(src.indexOf('function cleanup()'));
  assert.match(body, /if \(keySet && !lockGiven\) \{ try \{ setKey\(randomBytes\(32\)/);
  const main = src.slice(src.indexOf('let code = 0;'));
  assert.ok(main.indexOf('keySet = true') > main.indexOf("setKey(key.toString('hex'))"));
});

test('the lock goes to the next call (rename to ios-background) only after the GitHub half is done', () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, '..', 'bin', 'app-qa.mjs'), 'utf8');
  const main = src.slice(src.indexOf('let code = 0;'));
  assert.match(main, /if \(ghPlatforms\.length\) renamePending = true;\s+else giveLock\(\);/);
  assert.match(main, /await waitGithub\(\);\s+if \(renamePending\) giveLock\(\);/);
  assert.equal((src.match(/'--title', tag \+ ' ios-background'/g) || []).length, 1);
});

test('acquireLock: one deadline for every retry, and the holder is asked twice', () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, '..', 'bin', 'app-qa.mjs'), 'utf8');
  const fn = src.slice(src.indexOf('async function acquireLock'), src.indexOf("const rid = 'aq-'"));
  assert.match(fn, /await sweepAndLock\(waitUntil\)/);
  assert.equal((fn.match(/await holderNow\(\)/g) || []).length, 2);
  assert.ok(!/attempt >= 5/.test(fn));
});
