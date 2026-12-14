// Ship must refuse a mistyped flag before it can reach git push. Protected: do not loosen to pass (see AGENTS.md).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

const ship = (args, env = {}) => spawnSync(process.execPath, ['scripts/ship.mjs', ...args], { encoding: 'utf8', env: { ...process.env, ...env } });

test('ship refuses unknown arguments with exit 2 and usage', () => {
  for (const a of ['--dryrun', '--help', 'x']) {
    const r = ship([a]);
    assert.equal(r.status, 2, a);
    assert.match(r.stderr, /Usage: npm run ship/);
  }
});

test('ship refuses npm_config_dryrun (npm swallowed a misspelt flag)', () => {
  const r = ship([], { npm_config_dryrun: 'true' });
  assert.equal(r.status, 2);
});
