import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { parseFlows } from '../runner/flows.mjs';

function cli(input, status) {
  const result = spawnSync(process.execPath, ['bin/mobile-qa.mjs', input], {
    encoding: 'utf8', timeout: 10000, env: { ...process.env, PATH: '' },
  });
  if (result.error) throw result.error;
  assert.equal(result.status, status, result.stdout + result.stderr);
  return result.stdout;
}

const fixtures = new Map([
  ['/ok.html', /TOP-MARKER[\s\S]*<footer[^>]*>BOTTOM-MARKER/],
  ['/overflow.html', /id="wide-banner"[^>]*width:640px/],
]);
const server = createServer((req, res) => {
  if (!fixtures.has(req.url)) return res.writeHead(404).end();
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(readFileSync('docs/fixtures' + req.url));
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
try {
  const base = 'http://127.0.0.1:' + server.address().port;
  for (const [path, content] of fixtures) {
    const response = await fetch(base + path, { redirect: 'error' });
    assert.equal(response.status, 200);
    assert.match(await response.text(), content);
  }
  assert.match(cli('--help', 0), /mobile-qa/);
  assert.match(cli(base + '/ok.html', 2), /refused .*: private IP \(runner cannot reach it\)/);
} finally {
  server.close();
}

const examples = readdirSync('examples').filter(name => name.endsWith('.json'));
assert.ok(examples.length);
for (const file of examples) {
  const doc = JSON.parse(readFileSync('examples/' + file, 'utf8'));
  assert.equal(parseFlows(doc).flows.length, doc.flows.length, file);
}
console.log('Passed fixture and CLI checks, parsed %d examples.', examples.length);
