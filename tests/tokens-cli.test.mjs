// Token CLI test: plain-JS local management script. Tokens are hashed at
// rest; list/revoke never print hashes or token values.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = path.join(root, 'scripts', 'tokens.mjs');
const tmp = mkdtempSync(path.join(tmpdir(), 'herdr-bridge-tokens-'));
const tokensFile = path.join(tmp, 'tokens.json');
const env = { ...process.env, HERDR_BRIDGE_TOKENS_FILE: tokensFile };

function run(args) {
  const res = spawnSync(process.execPath, [cli, ...args], { env, encoding: 'utf8' });
  assert.equal(res.status, 0, `tokens.mjs ${args.join(' ')} failed: ${res.stderr}`);
  return res.stdout;
}

test('add hashes the token at rest, list shows it, revoke marks it revoked', () => {
  const out = run(['add', 'grok2']);
  const match = out.match(/[0-9a-f]{64}/);
  assert.ok(match, 'add prints a 64-hex token');
  const token = match[0];

  const fileContent = readFileSync(tokensFile, 'utf8');
  const hash = createHash('sha256').update(token).digest('hex');
  assert.ok(fileContent.includes(hash), 'tokens file contains sha256(token)');
  assert.ok(!fileContent.includes(token), 'tokens file must not contain the plaintext token');
  assert.ok(out.includes('grok2'), 'add output shows the label');

  const listed = run(['list']);
  assert.ok(listed.includes('grok2'), 'list shows grok2');
  assert.ok(!listed.includes(hash), 'list must not print hashes');
  assert.ok(!listed.includes(token), 'list must not print the token');

  run(['revoke', 'grok2']);

  const after = run(['list']);
  const line = after.split('\n').find((l) => l.includes('grok2'));
  assert.ok(line, 'list still shows grok2 after revoke');
  assert.match(line, /revoked=\d{4}-/, 'list shows a revoked timestamp');
});
