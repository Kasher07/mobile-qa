import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';

for (const dir of ['bin', 'runner', 'scripts']) {
  for (const file of readdirSync(dir)) {
    if (file.endsWith('.mjs')) execFileSync(process.execPath, ['--check', dir + '/' + file], { stdio: 'inherit' });
  }
}

for (const file of readdirSync('runner').filter(name => name.endsWith('.sh'))) {
  try {
    execFileSync('bash', ['-n', 'runner/' + file], { stdio: 'inherit' });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    console.warn('Bash unavailable, skipping shell syntax checks.');
    break;
  }
}
