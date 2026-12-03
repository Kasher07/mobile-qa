import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { callDeadline, cancelledFromOutside } from '../bin/app-qa-lib.mjs';

const view = (conclusion, jobs, status = 'completed') => ({ status, conclusion, jobs: jobs.map(([name, c]) => ({ name, conclusion: c })) });

test('a run cancelled from outside is no verdict on the app', () => {
  assert.match(cancelledFromOutside(view('cancelled', [['android-app', 'cancelled'], ['ios-app', 'cancelled'], ['android light 01', 'cancelled']])), /cancelled from outside/);
  // skipped jobs (a platform that was not asked for) do not matter; a build that finished before the cancel does not either
  assert.ok(cancelledFromOutside(view('cancelled', [['ios-app', 'skipped'], ['android-app', 'success'], ['android light 01', 'cancelled']])));
});

test('a failed or timed-out job is an ordinary failed run, not an outside cancel', () => {
  assert.equal(cancelledFromOutside(view('cancelled', [['android-app', 'failure'], ['android light 01', 'cancelled']])), null);
  assert.equal(cancelledFromOutside(view('cancelled', [['android-app', 'timed_out']])), null);
  assert.equal(cancelledFromOutside(view('failure', [['android-app', 'cancelled']])), null);
  assert.equal(cancelledFromOutside(view('success', [['android-app', 'success']])), null);
});

test('a run that has not finished, or no view at all, is not cancelled', () => {
  assert.equal(cancelledFromOutside(view(null, [['android-app', null]], 'in_progress')), null);
  assert.equal(cancelledFromOutside(view('cancelled', [], 'in_progress')), null);
  assert.equal(cancelledFromOutside(null), null);
});

test('the call deadline counts from the start of the call; no limit = never', () => {
  assert.equal(callDeadline(1000, 100), 1000 + 100 * 60000);
  assert.equal(callDeadline(1000, '90'), 1000 + 90 * 60000);
  for (const none of [undefined, null, '', 0, '0', -5, 'abc', NaN]) assert.equal(callDeadline(1000, none), Infinity, String(none));
});

test('an error before the main try block exits 2 ("could not check") with an error line, never Node\'s default 1', () => {
  const tool = path.join(import.meta.dirname, '..', 'bin', 'app-qa.mjs');
  for (const args of [['--app', path.join(import.meta.dirname, 'no-such-app-dir')], ['--bogus'], ['--app', 'x', '--max-min', 'soon']]) {
    const r = spawnSync(process.execPath, [tool, ...args], { encoding: 'utf8', windowsHide: true });
    assert.equal(r.status, 2, args.join(' ') + ': ' + r.stdout + r.stderr);
    assert.match(r.stdout, /\[app-qa\] error: /);
  }
});
