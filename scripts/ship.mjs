import { execFileSync } from 'node:child_process';

const args = process.argv.slice(2);
if (args.some((a) => a !== '--dry-run')) {
  console.error('Usage: npm run ship [-- --dry-run]');
  process.exit(2);
}
const dry = args.includes('--dry-run') || process.env.npm_config_dry_run === 'true';
const dirty = () => execFileSync('git', ['status', '--porcelain', '--untracked-files=all']).length > 0;
const head = () => execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
if (dirty()) throw new Error('Refusing to ship a dirty working tree.');
const sha = head();
execFileSync(process.execPath, ['scripts/check.mjs'], { stdio: 'inherit' });
if (dirty() || head() !== sha) throw new Error('Tree or HEAD changed during check; refusing to push.');
// No deployment exists: the smoke is a quick real run of the CLI. Red = nothing is pushed (the equivalent of a rollback).
execFileSync(process.execPath, ['checks/smoke.mjs'], { stdio: 'inherit' });
if (dirty() || head() !== sha) throw new Error('Tree or HEAD changed during smoke; refusing to push.');
const push = ['push', 'origin', sha + ':refs/heads/main'];
if (dry) console.log('Dry run: git ' + push.join(' '));
else execFileSync('git', push, { stdio: 'inherit' });
