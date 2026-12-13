import { execFileSync } from 'node:child_process';

const args = process.argv.slice(2);
if (args.length > 1 || (args.length && args[0] !== '--dry-run')) {
  throw new Error('Usage: npm run ship [-- --dry-run]');
}
function requireClean() {
  if (execFileSync('git', ['status', '--porcelain', '--untracked-files=all']).length) {
    throw new Error('Refusing to ship a dirty working tree.');
  }
}

// npm swallows "--dry-run" after "npm run ship" and exposes it as an env var.
const dry = args[0] === '--dry-run' || process.env.npm_config_dry_run === 'true';
const head = () => execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
requireClean();
const startSha = head();
execFileSync(process.execPath, ['scripts/check.mjs'], { stdio: 'inherit' });
execFileSync(process.execPath, ['--test', 'test/*.test.mjs'], { stdio: 'inherit' });
requireClean();
if (head() !== startSha) throw new Error('HEAD changed while checks ran; refusing to push.');
const push = ['push', 'origin', 'HEAD:main'];
if (dry) console.log('Dry run: git ' + push.join(' '));
else execFileSync('git', push, { stdio: 'inherit' });
