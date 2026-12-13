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

requireClean();
execFileSync(process.execPath, ['scripts/check.mjs'], { stdio: 'inherit' });
execFileSync(process.execPath, ['--test', 'test/*.test.mjs'], { stdio: 'inherit' });
requireClean();
const push = ['push', 'origin', 'HEAD:main'];
if (args[0] === '--dry-run') console.log('Dry run: git ' + push.join(' '));
else execFileSync('git', push, { stdio: 'inherit' });
