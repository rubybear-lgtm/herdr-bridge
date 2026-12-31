#!/usr/bin/env node
// Local-only per-client token management. There is deliberately no HTTP
// API for this: a stolen token must not be able to mint new tokens.
// Tokens are stored hashed (sha256 hex) at mode 0600; the plaintext is
// printed exactly once, on `add`.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';

function tokensFilePath() {
  if (process.env.HERDR_BRIDGE_TOKENS_FILE) return process.env.HERDR_BRIDGE_TOKENS_FILE;
  if (process.env.HERDR_BRIDGE_STATE_FILE) {
    return path.join(path.dirname(process.env.HERDR_BRIDGE_STATE_FILE), 'tokens.json');
  }
  return path.join(os.homedir(), '.local', 'state', 'herdr-bridge', 'tokens.json');
}

function loadStore() {
  try {
    const parsed = JSON.parse(fs.readFileSync(tokensFilePath(), 'utf8'));
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.tokens)) return parsed;
  } catch {}
  return { version: 1, tokens: [] };
}

function saveStore(data) {
  const file = tokensFilePath();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
  try {
    fs.chmodSync(file, 0o600);
  } catch {}
}

function usage() {
  process.stderr.write('usage: tokens.mjs add <label> | list | revoke <idOrLabel>\n');
  process.exit(1);
}

const [command, arg] = process.argv.slice(2);

if (command === 'add') {
  if (!arg) usage();
  const token = randomBytes(32).toString('hex');
  const entry = {
    id: randomBytes(16).toString('hex'),
    label: arg,
    hash: createHash('sha256').update(token).digest('hex'),
    createdAt: new Date().toISOString(),
  };
  const data = loadStore();
  data.tokens.push(entry);
  saveStore(data);
  process.stdout.write(`warning: save this token now; it is shown only once and cannot be recovered\n`);
  process.stdout.write(`label: ${entry.label}\n`);
  process.stdout.write(`id: ${entry.id}\n`);
  process.stdout.write(`token: ${token}\n`);
} else if (command === 'list') {
  const data = loadStore();
  if (!data.tokens.length) {
    process.stdout.write('no tokens\n');
  }
  for (const t of data.tokens) {
    process.stdout.write(
      `${t.id} ${t.label} created=${t.createdAt} revoked=${t.revokedAt || '-'} lastUsed=${t.lastUsedAt || '-'}\n`,
    );
  }
} else if (command === 'revoke') {
  if (!arg) usage();
  const data = loadStore();
  let entry = data.tokens.find((t) => t.id === arg);
  if (!entry) entry = data.tokens.find((t) => t.label === arg && !t.revokedAt) || data.tokens.find((t) => t.label === arg);
  if (!entry) {
    process.stderr.write(`tokens.mjs: no token matching ${arg}\n`);
    process.exit(1);
  }
  entry.revokedAt = new Date().toISOString();
  saveStore(data);
  process.stdout.write(`revoked: ${entry.id} ${entry.label}\n`);
} else {
  usage();
}
