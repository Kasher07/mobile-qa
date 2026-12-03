import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { NO_RUN_SUFFIX, orphanedLocks } from '../bin/app-qa-lib.mjs';

// 2026-12-03: release app-qa-aq-20261203145410-41fa had no run (404) and blocked 33 queued calls for ~3 h.
const now = Date.parse('2026-12-03T18:00:00Z');
const min = (m) => new Date(now - m * 60000).toISOString();
const rel = (id, ageMin, name) => ({ tagName: 'app-qa-' + id, name: name ?? 'app-qa-' + id, createdAt: min(9999), publishedAt: min(ageMin) });
const run = (id, status, createdAgo, updatedAgo = createdAgo) => ({ displayTitle: id, status, createdAt: min(createdAgo), updatedAt: min(updatedAgo) });

test('orphanedLocks: a release older than the grace whose run is gone is an orphan', () => {
  assert.deepEqual(orphanedLocks([rel('aq-1', 120)], [], now), ['app-qa-aq-1']);
  assert.deepEqual(orphanedLocks([rel('aq-1', 120)], [run('aq-other', 'in_progress', 10)], now), ['app-qa-aq-1']);
});

test('orphanedLocks: inside the grace the run may not be dispatched yet', () => {
  assert.deepEqual(orphanedLocks([rel('aq-1', 14)], [], now), []);
  assert.deepEqual(orphanedLocks([rel('aq-1', 16)], [], now), ['app-qa-aq-1']);
});

test('orphanedLocks: a queued or running run keeps its release, however long', () => {
  for (const status of ['queued', 'in_progress', 'waiting', 'requested', 'pending']) {
    assert.deepEqual(orphanedLocks([rel('aq-1', 170)], [run('aq-1', status, 169)], now), [], status);
  }
});

test('orphanedLocks: a run completed within the last 5 minutes keeps it (results download, cleanup); an older one does not', () => {
  assert.deepEqual(orphanedLocks([rel('aq-1', 60)], [run('aq-1', 'completed', 50, 3)], now), []);
  assert.deepEqual(orphanedLocks([rel('aq-1', 60)], [run('aq-1', 'completed', 50, 8)], now), ['app-qa-aq-1']);
});

test('orphanedLocks: background iOS, run-less (Codemagic only), non app-qa and 180 min+ releases are not its business', () => {
  assert.deepEqual(orphanedLocks([rel('aq-1', 60, 'app-qa-aq-1 ios-background')], [], now), []);
  assert.deepEqual(orphanedLocks([rel('aq-1', 60, 'app-qa-aq-1' + NO_RUN_SUFFIX)], [], now), []);
  assert.deepEqual(orphanedLocks([{ tagName: 'v1.0', name: 'v1.0', publishedAt: min(60) }], [], now), []);
  assert.deepEqual(orphanedLocks([rel('aq-1', 181)], [], now), []); // the 180-minute sweep deletes it
});

test('orphanedLocks: a full run list that starts after the release cannot prove its run is gone', () => {
  const full = Array.from({ length: 50 }, (_, i) => run('aq-n' + i, 'completed', 30 - i * 0.1, 29));
  assert.deepEqual(orphanedLocks([rel('aq-1', 120)], full, now), []);
  assert.deepEqual(orphanedLocks([rel('aq-1', 20)], full, now), ['app-qa-aq-1']); // the list reaches back past its publish time
  assert.deepEqual(orphanedLocks([rel('aq-1', 120)], full.slice(0, 49), now), ['app-qa-aq-1']); // not full: complete
});

test('orphanedLocks: the release age is publishedAt, never the commit date in createdAt', () => {
  assert.deepEqual(orphanedLocks([{ tagName: 'app-qa-aq-1', name: 'app-qa-aq-1', createdAt: min(600), publishedAt: min(2) }], [], now), []);
});

test('app-qa.mjs sweeps orphans with a 30 s confirmation and marks run-less releases', () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, '..', 'bin', 'app-qa.mjs'), 'utf8');
  assert.match(src, /orphanedLocks\(allRels, runs/);
  assert.match(src, /deleted orphaned lock ' \+ t \+ ' \(its run is gone\)/);
  assert.match(src, /ORPHAN_CONFIRM_MS = 30000/);
  assert.match(src, /if \(!ghPlatforms\.length\) \{ try \{ gh\(\['release', 'edit', tag, '-R', REPO, '--title', tag \+ NO_RUN_SUFFIX\]\)/);
});
