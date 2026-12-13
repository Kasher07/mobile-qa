import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';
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
    // Tests build paths dynamically ('../runner/' + f + '.mjs', path.join(root, 'runner', 'x.sh')),
    // so also select any test that mentions the changed file's directory. This over-tests, never under-tests.
    const source = readFileSync(test, 'utf8');
    return changed.some(path => {
      const dir = dirname(path);
      return source.includes(path) || source.includes(basename(path))
        || (dir !== '.' && (source.includes(dir + '/') || source.includes("'" + dir + "'")));
    });
  });

if (tests.length) execFileSync(process.execPath, ['--test', ...tests], { stdio: 'inherit' });
else console.log('No affected tests.');
