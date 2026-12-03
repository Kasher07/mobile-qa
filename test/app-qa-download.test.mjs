import assert from 'node:assert/strict';
import { test } from 'node:test';

import { downloadBackoffS, transientDownloadError } from '../bin/app-qa-lib.mjs';

test('artifact throttling and dropped connections are waited out; a missing artifact is not', () => {
  assert.ok(transientDownloadError('error downloading res-ios-light-09-thong-bao: HTTP 503: 503 Egress is over the account limit. (https://x)'));
  assert.ok(transientDownloadError('HTTP 502: Bad Gateway'));
  assert.ok(transientDownloadError('read tcp 1.2.3.4: ECONNRESET'));
  assert.ok(transientDownloadError('unexpected EOF'));
  assert.ok(!transientDownloadError('no valid artifacts found to download'));
  assert.ok(!transientDownloadError('HTTP 404: Not Found'));
  assert.ok(!transientDownloadError(undefined));
});

test('the waits grow to five minutes and add up to about 17 minutes over six retries', () => {
  const waits = [1, 2, 3, 4, 5, 6].map(downloadBackoffS);
  assert.deepEqual(waits, [30, 60, 120, 240, 300, 300]);
  assert.equal(waits.reduce((a, b) => a + b, 0), 1050);
});
