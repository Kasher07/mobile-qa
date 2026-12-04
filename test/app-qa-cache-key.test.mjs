import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { cacheKeyHex } from '../bin/app-qa-lib.mjs';

test('cacheKeyHex: created once as 64 hex digits, then the same value on every call; a malformed file is replaced', () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'aq-key-')), 'kit');
  const a = cacheKeyHex(dir);
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.equal(cacheKeyHex(dir), a);
  assert.equal(fs.readFileSync(path.join(dir, 'app-qa-cache.key'), 'utf8').trim(), a);
  fs.writeFileSync(path.join(dir, 'app-qa-cache.key'), 'garbage');
  const b = cacheKeyHex(dir);
  assert.match(b, /^[0-9a-f]{64}$/);
  assert.notEqual(b, a);
  assert.equal(cacheKeyHex(dir), b);
});
