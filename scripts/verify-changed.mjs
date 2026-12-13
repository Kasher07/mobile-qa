import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';
import './check.mjs';

function paths(...args) {
  return execFileSync('git', [...args, '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean);
}

// A single revision compares against the working tree, including staged edits.
const changed = [
  ...paths('diff', '--name-only', '--no-renames', 'origin/main'),
  ...paths('ls-files', '--others', '--exclude-standard'),
];
const full = changed.some(path => ['package.json', 'package-lock.json', '.gitattributes'].includes(path)
  || path.startsWith('.github/workflows/'));
const tests = readdirSync('test').filter(name => name.endsWith('.test.mjs'))
  .map(name => 'test/' + name).filter(test => {
    if (full || changed.includes(test)) return true;
    // Some tests construct paths with path.join(root, 'runner', 'file.sh').
    const source = readFileSync(test, 'utf8');
    return changed.some(path => source.includes(path) || source.includes(basename(path)));
  });

if (tests.length) execFileSync(process.execPath, ['--test', ...tests], { stdio: 'inherit' });
else console.log('No affected tests.');
