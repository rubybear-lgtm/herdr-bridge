// Integration test: real HTTP/MCP surface against a fake `herdr` binary.
// No network beyond loopback, no real herdr server.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, existsSync, statSync, writeFileSync, utimesSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import * as net from 'node:net';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fakeHerdr = path.join(root, 'tests', 'fixtures', 'fake-herdr.mjs');
const fakeOmp = path.join(root, 'tests', 'fixtures', 'fake-omp.mjs');
const serverTs = path.join(root, 'src', 'server.ts');

let server;
let base;
let tmp;
let logFile;
let stateFile;
let tokensFile;
let auditLogFile;
let claudeConfigFile;
let ompLogFile;
let aliasesFile;
const TOKEN = 'test-token';

async function freePort() {
  const srv = net.createServer();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  await new Promise((r) => srv.close(r));
  return port;
}

function fakeLog() {
  if (!existsSync(logFile)) return [];
  return readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l).argv);
}

async function createSession(payload) {
  const res = await fetch(`${base}/v1/sessions`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify(payload),
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

async function deleteSession(id) {
  const res = await fetch(`${base}/v1/sessions/${id}`, { method: 'DELETE', headers: auth });
  assert.equal(res.status, 204);
}

function agentStartFor(name) {
  const starts = fakeLog().filter((a) => a[0] === 'agent' && a[1] === 'start' && a[2] === name);
  assert.equal(starts.length, 1, `exactly one agent start for ${name}`);
  return starts[0];
}

async function waitForHealthz() {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/healthz`);
      if (res.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server did not become healthy');
}

before(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), 'herdr-bridge-test-'));
  logFile = path.join(tmp, 'fake-herdr.log');
  stateFile = path.join(tmp, 'sessions.json');
  tokensFile = path.join(tmp, 'tokens.json');
  auditLogFile = path.join(tmp, 'audit.log');
  claudeConfigFile = path.join(tmp, 'claude.json');
  ompLogFile = path.join(tmp, 'fake-omp.log');
  aliasesFile = path.join(tmp, 'model-aliases.json');
  writeFileSync(
    aliasesFile,
    JSON.stringify({
      aliases: { cheap: 'deepseek-v4-flash', badop: 'claude-opus-5-5' },
      intents: { fast: 'cheap' },
    }),
  );
  writeFileSync(
    tokensFile,
    JSON.stringify({
      version: 1,
      tokens: [
        {
          id: 'grok-client-1',
          label: 'grok',
          hash: createHash('sha256').update('client-token').digest('hex'),
          createdAt: new Date().toISOString(),
        },
      ],
    }),
  );
  writeFileSync(claudeConfigFile, JSON.stringify({ projects: {} }));
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, [serverTs], {
    cwd: root,
    env: {
      ...process.env,
      HERDR_BIN: fakeHerdr,
      HERDR_BRIDGE_TOKEN: TOKEN,
      HERDR_BRIDGE_PORT: String(port),
      HERDR_BRIDGE_STATE_FILE: stateFile,
      HERDR_BRIDGE_ROOTS: tmp,
      HERDR_BRIDGE_TOKENS_FILE: tokensFile,
      HERDR_BRIDGE_AUDIT_LOG: auditLogFile,
      HERDR_BRIDGE_CLAUDE_CONFIG: claudeConfigFile,
      HERDR_BRIDGE_REAP_INTERVAL_MS: '200',
      HERDR_BRIDGE_OMP_BIN: fakeOmp,
      HERDR_BRIDGE_MODEL_ALIASES_FILE: aliasesFile,
      HERDR_BRIDGE_TRUST_TAILSCALE_USER: '',
      FAKE_HERDR_LOG: logFile,
      FAKE_OMP_LOG: ompLogFile,
      FAKE_READ_MARKER: 'DONE_MARKER_7',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stderr.on('data', (d) => process.stderr.write(`[server] ${d}`));
  await waitForHealthz();
});

after(() => {
  if (server) server.kill('SIGTERM');
});

const auth = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };

test('healthz needs no auth and reports fake herdr', async () => {
  const res = await fetch(`${base}/healthz`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.herdr, true);
});

test('unauthenticated requests get 401', async () => {
  const res = await fetch(`${base}/v1/kinds`);
  assert.equal(res.status, 401);
  const body = await res.json();
  assert.equal(body.error.code, 'unauthorized');
});

test('tailscale login header alone is rejected when trust is off (main server)', async () => {
  const res = await fetch(`${base}/v1/kinds`, {
    headers: { 'Tailscale-User-Login': 'rubybear-lgtm@github' },
  });
  assert.equal(res.status, 401, 'identity header must not authenticate while trust is off');
  const body = await res.json();
  assert.equal(body.error.code, 'unauthorized');
});

test('cwd outside HERDR_BRIDGE_ROOTS is rejected with 400', async () => {
  const res = await fetch(`${base}/v1/sessions`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ kind: 'omp', cwd: '/etc', task: 'hello' }),
  });
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.equal(body.error.code, 'cwd_outside_roots');
});

test('create omp session with poteto preamble reaches fake herdr prompt', async () => {
  const res = await fetch(`${base}/v1/sessions`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({
      kind: 'omp',
      cwd: tmp,
      task: 'fix the flaky test',
      mode: 'poteto',
      label: 'Fix Flaky Test!',
      idempotencyKey: 'key-1',
      timeoutMs: 600000,
    }),
  });
  assert.equal(res.status, 201);
  const session = await res.json();
  assert.equal(session.kind, 'omp');
  assert.equal(session.mode, 'poteto');
  assert.equal(session.name, 'fix-flaky-test');
  assert.ok(session.workspaceId, 'workspaceId present');
  assert.ok(session.paneId, 'paneId present');

  const creates = fakeLog().filter((a) => a[0] === 'workspace' && a[1] === 'create');
  assert.equal(creates.length, 1);
  assert.ok(creates[0].includes('--no-focus'));

  const starts = fakeLog().filter((a) => a[0] === 'agent' && a[1] === 'start');
  assert.equal(starts.length, 1);
  assert.equal(starts[0][starts[0].indexOf('--timeout') + 1], '300000', 'agent start timeout clamped to herdr cap');

  const prompts = fakeLog().filter((a) => a[0] === 'agent' && a[1] === 'prompt');
  assert.equal(prompts.length, 1);
  const promptText = prompts[0][3];
  assert.ok(
    promptText.startsWith(
      'poteto-mode pinned. Every turn follows skill://poteto-mode (playbook router + principles index). Unpin with /poteto-mode off.\n\n',
    ),
    'poteto preamble prepended verbatim',
  );
  assert.ok(promptText.endsWith('fix the flaky test'));

  // Output endpoint.
  const out = await fetch(`${base}/v1/sessions/${session.id}/output?lines=10`, { headers: auth });
  assert.equal(out.status, 200);
  const outBody = await out.json();
  assert.match(outBody.text, /fake output for fix-flaky-test/);

  // Focus endpoint brings workspace and agent front; create stayed --no-focus.
  assert.equal(fakeLog().filter((a) => a[0] === 'workspace' && a[1] === 'focus').length, 0);
  const foc = await fetch(`${base}/v1/sessions/${session.id}/focus`, { method: 'POST', headers: auth, body: '{}' });
  assert.equal(foc.status, 200);
  const focBody = await foc.json();
  assert.equal(focBody.result.focused, true);
  assert.equal(focBody.result.workspaceId, session.workspaceId);
  const wsFocus = fakeLog().filter((a) => a[0] === 'workspace' && a[1] === 'focus');
  assert.equal(wsFocus.length, 1);
  assert.equal(wsFocus[0][2], session.workspaceId);
  const agFocus = fakeLog().filter((a) => a[0] === 'agent' && a[1] === 'focus');
  assert.equal(agFocus.length, 1);
  assert.equal(agFocus[0][2], session.name);

  // Idempotency: replay returns same session, no second workspace.
  const replay = await fetch(`${base}/v1/sessions`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ kind: 'omp', cwd: tmp, task: 'fix the flaky test', mode: 'poteto', idempotencyKey: 'key-1' }),
  });
  assert.ok(replay.status === 200 || replay.status === 201);
  const replayBody = await replay.json();
  assert.equal(replayBody.id, session.id);
  const createsAfter = fakeLog().filter((a) => a[0] === 'workspace' && a[1] === 'create');
  assert.equal(createsAfter.length, 1, 'idempotent replay must not create a second workspace');

  // Close removes the record.
  const del = await fetch(`${base}/v1/sessions/${session.id}`, { method: 'DELETE', headers: auth });
  assert.equal(del.status, 204);
  const gone = await fetch(`${base}/v1/sessions/${session.id}`, { headers: auth });
  assert.equal(gone.status, 404);
});

test('MCP initialize, tools/list, tools/call', async () => {
  async function rpc(payload) {
    const res = await fetch(`${base}/mcp`, { method: 'POST', headers: auth, body: JSON.stringify(payload) });
    return { status: res.status, body: res.status === 202 ? null : await res.json() };
  }

  const init = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.equal(init.status, 200);
  assert.equal(init.body.result.protocolVersion, '2025-03-26');
  assert.equal(init.body.result.serverInfo.name, 'herdr-bridge');

  const list = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  const names = list.body.result.tools.map((t) => t.name);
  for (const expected of ['herdr_status', 'herdr_list_kinds', 'herdr_start_session', 'herdr_prompt', 'herdr_focus_session', 'herdr_close_session']) {
    assert.ok(names.includes(expected), `tools/list includes ${expected}`);
  }

  const call = await rpc({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'herdr_list_kinds', arguments: {} },
  });
  assert.equal(call.body.result.isError, undefined);
  const text = call.body.result.content[0].text;
  const kinds = JSON.parse(text).kinds.map((k) => k.kind);
  assert.deepEqual(kinds.sort(), ['claude', 'omp']);

  const notif = await rpc({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
  assert.equal(notif.status, 202);

  const get405 = await fetch(`${base}/mcp`, { headers: auth });
  assert.equal(get405.status, 405);
});

test('MCP Apps UI: meta linkage, resources, structuredContent', async () => {
  async function rpc(payload) {
    const res = await fetch(`${base}/mcp`, { method: 'POST', headers: auth, body: JSON.stringify(payload) });
    return { status: res.status, body: res.status === 202 ? null : await res.json() };
  }

  const list = await rpc({ jsonrpc: '2.0', id: 70, method: 'tools/list', params: {} });
  const byName = Object.fromEntries(list.body.result.tools.map((t) => [t.name, t]));
  assert.equal(byName.herdr_list_sessions._meta.ui.resourceUri, 'ui://herdr-bridge/sessions.html');
  assert.equal(byName.herdr_close_session._meta.ui.resourceUri, 'ui://herdr-bridge/sessions.html');
  for (const name of ['herdr_start_session', 'herdr_get_session', 'herdr_prompt', 'herdr_read_output']) {
    assert.equal(byName[name]._meta.ui.resourceUri, 'ui://herdr-bridge/session.html', `${name} links to session card`);
  }
  assert.equal(byName.herdr_status._meta?.ui, undefined);

  const init = await rpc({ jsonrpc: '2.0', id: 71, method: 'initialize', params: {} });
  assert.deepEqual(init.body.result.capabilities.resources, { listChanged: false });

  const resList = await rpc({ jsonrpc: '2.0', id: 72, method: 'resources/list', params: {} });
  assert.equal(resList.body.result.resources.length, 2);
  for (const r of resList.body.result.resources) {
    assert.equal(r.mimeType, 'text/html;profile=mcp-app');
    assert.ok(r.uri.startsWith('ui://'), `resource uri is ui:// (${r.uri})`);
  }

  const readSessions = await rpc({
    jsonrpc: '2.0',
    id: 73,
    method: 'resources/read',
    params: { uri: 'ui://herdr-bridge/sessions.html' },
  });
  assert.equal(readSessions.body.result.contents[0].mimeType, 'text/html;profile=mcp-app');
  assert.ok(readSessions.body.result.contents[0].text.includes('ui/initialize'));
  assert.ok(readSessions.body.result.contents[0].text.includes('herdr_list_sessions'));

  const readSession = await rpc({
    jsonrpc: '2.0',
    id: 74,
    method: 'resources/read',
    params: { uri: 'ui://herdr-bridge/session.html' },
  });
  assert.ok(readSession.body.result.contents[0].text.includes('herdr_prompt'));

  const missing = await rpc({
    jsonrpc: '2.0',
    id: 75,
    method: 'resources/read',
    params: { uri: 'ui://herdr-bridge/nope.html' },
  });
  assert.equal(missing.body.error.code, -32002);

  const templates = await rpc({ jsonrpc: '2.0', id: 76, method: 'resources/templates/list', params: {} });
  assert.deepEqual(templates.body.result.resourceTemplates, []);

  const listed = await rpc({
    jsonrpc: '2.0',
    id: 77,
    method: 'tools/call',
    params: { name: 'herdr_list_sessions', arguments: {} },
  });
  assert.ok(Array.isArray(listed.body.result.structuredContent.sessions));

  const created = await createSession({ kind: 'omp', cwd: tmp, label: 'ui-card' });
  assert.equal(created.status, 201);
  const id = created.body.id;
  try {
    const read = await rpc({
      jsonrpc: '2.0',
      id: 78,
      method: 'tools/call',
      params: { name: 'herdr_read_output', arguments: { id } },
    });
    assert.equal(read.body.result.structuredContent.id, id);
    assert.equal(typeof read.body.result.structuredContent.text, 'string');
  } finally {
    await deleteSession(id);
  }
});

test('create with focus=true uses --focus and brings workspace front', async () => {
  const res = await fetch(`${base}/v1/sessions`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ kind: 'omp', cwd: tmp, label: 'Focus Me', focus: true }),
  });
  assert.equal(res.status, 201);
  const s = await res.json();
  const mine = fakeLog().filter((a) => a[0] === 'workspace' && a[1] === 'create' && a.includes('Focus Me'));
  assert.equal(mine.length, 1);
  assert.ok(mine[0].includes('--focus'));
  assert.ok(!mine[0].includes('--no-focus'));
  const wf = fakeLog().filter((a) => a[0] === 'workspace' && a[1] === 'focus' && a[2] === s.workspaceId);
  assert.equal(wf.length, 1);
  const del = await fetch(`${base}/v1/sessions/${s.id}`, { method: 'DELETE', headers: auth });
  assert.equal(del.status, 204);
});

test('no env token: server generates local token file (0600), fail-closed until presented', async () => {
  const port = await freePort();
  const tokenFile = path.join(tmp, 'token-file-test', 'token');
  const env = { ...process.env };
  delete env.HERDR_BRIDGE_TOKEN;
  delete env.HERDR_BRIDGE_ALLOW_INSECURE_LOOPBACK;
  const child = spawn(process.execPath, [serverTs], {
    cwd: root,
    env: {
      ...env,
      HERDR_BIN: fakeHerdr,
      FAKE_HERDR_LOG: logFile,
      HERDR_BRIDGE_PORT: String(port),
      HERDR_BRIDGE_STATE_FILE: path.join(tmp, 'token-file-test', 'sessions.json'),
      HERDR_BRIDGE_TOKEN_FILE: tokenFile,
      HERDR_BRIDGE_ROOTS: tmp,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const base2 = `http://127.0.0.1:${port}`;
  try {
    const deadline = Date.now() + 10000;
    let healthy = false;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`${base2}/healthz`);
        if (res.ok) { healthy = true; break; }
      } catch {}
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(healthy, 'token-file server becomes healthy');

    assert.ok(existsSync(tokenFile), 'token file generated');
    assert.equal(statSync(tokenFile).mode & 0o777, 0o600, 'token file mode is 0600');
    const fileToken = readFileSync(tokenFile, 'utf8').trim();
    assert.match(fileToken, /^[0-9a-f]{64}$/, 'token is 32 random bytes hex');

    const unauth = await fetch(`${base2}/v1/kinds`);
    assert.equal(unauth.status, 401, 'unauthenticated /v1/kinds rejected');

    const wrong = await fetch(`${base2}/v1/kinds`, { headers: { authorization: 'Bearer wrong-token' } });
    assert.equal(wrong.status, 401, 'wrong token rejected');

    const ok = await fetch(`${base2}/v1/kinds`, { headers: { authorization: `Bearer ${fileToken}` } });
    assert.equal(ok.status, 200, 'request with file token succeeds');
  } finally {
    child.kill('SIGTERM');
  }
});

test('tailscale identity trust: allowlist login passes, others fail, bearer wins', async () => {
  const port = await freePort();
  const audit2Log = path.join(tmp, 'audit2.log');
  const env = { ...process.env };
  delete env.HERDR_BRIDGE_ALLOW_INSECURE_LOOPBACK;
  const child = spawn(process.execPath, [serverTs], {
    cwd: root,
    env: {
      ...env,
      HERDR_BIN: fakeHerdr,
      FAKE_HERDR_LOG: logFile,
      HERDR_BRIDGE_TOKEN: TOKEN,
      HERDR_BRIDGE_TRUST_TAILSCALE_USER: 'rubybear-lgtm@github, other@example.com',
      HERDR_BRIDGE_PORT: String(port),
      HERDR_BRIDGE_STATE_FILE: path.join(tmp, 'tailscale-test', 'sessions.json'),
      HERDR_BRIDGE_TOKENS_FILE: path.join(tmp, 'tailscale-test', 'tokens.json'),
      HERDR_BRIDGE_AUDIT_LOG: audit2Log,
      HERDR_BRIDGE_ROOTS: tmp,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const base2 = `http://127.0.0.1:${port}`;
  try {
    const deadline = Date.now() + 10000;
    let healthy = false;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`${base2}/healthz`);
        if (res.ok) { healthy = true; break; }
      } catch {}
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(healthy, 'tailscale-trust server becomes healthy');

    const allowed = await fetch(`${base2}/v1/kinds`, {
      headers: { 'Tailscale-User-Login': 'rubybear-lgtm@github' },
    });
    assert.equal(allowed.status, 200, 'allowlisted tailscale login without bearer succeeds');

    const denied = await fetch(`${base2}/v1/kinds`, {
      headers: { 'Tailscale-User-Login': 'mallory@evil.example' },
    });
    assert.equal(denied.status, 401, 'non-allowlisted tailscale login is rejected');

    const bearerWins = await fetch(`${base2}/v1/kinds`, {
      headers: {
        authorization: `Bearer ${TOKEN}`,
        'Tailscale-User-Login': 'mallory@evil.example',
      },
    });
    assert.equal(bearerWins.status, 200, 'valid bearer wins over a non-allowlisted login header');

    const bearerOnly = await fetch(`${base2}/v1/kinds`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    assert.equal(bearerOnly.status, 200, 'bearer-only request still succeeds (regression)');

    const auditDeadline = Date.now() + 5000;
    let content = '';
    while (Date.now() < auditDeadline) {
      if (existsSync(audit2Log)) {
        content = readFileSync(audit2Log, 'utf8');
        if (content.includes('"token":"tailscale:rubybear-lgtm@github"')) break;
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.ok(
      content.includes('"token":"tailscale:rubybear-lgtm@github"'),
      'audit log records the tailscale identity label',
    );
    assert.ok(
      !content.includes('tailscale:mallory@evil.example'),
      'bearer-authenticated request keeps its bearer label, not the login header',
    );
    assert.ok(!content.includes(TOKEN), 'audit log must not contain token values');
  } finally {
    child.kill('SIGTERM');
  }
});

test('blocked start returns 202 with session and does not prompt', async () => {
  const res = await fetch(`${base}/v1/sessions`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({
      kind: 'omp',
      cwd: tmp,
      label: 'blocked-start-x',
      task: 'this task must not be prompted',
    }),
  });
  assert.equal(res.status, 202);
  const body = await res.json();
  assert.equal(body.blocked, true);
  assert.ok(body.id, 'session id present on blocked start');
  assert.equal(body.error.code, 'agent_not_ready');
  const prompts = fakeLog().filter(
    (a) => a[0] === 'agent' && a[1] === 'prompt' && a[2] === 'blocked-start-x',
  );
  assert.equal(prompts.length, 0, 'blocked start must not prompt');
  const del = await fetch(`${base}/v1/sessions/${body.id}`, { method: 'DELETE', headers: auth });
  assert.equal(del.status, 204);
});

test('ttlMs sets expiresAt and the reaper removes the session', async () => {
  const bad = await fetch(`${base}/v1/sessions`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ kind: 'omp', cwd: tmp, label: 'ttl-bad', ttlMs: -5 }),
  });
  assert.equal(bad.status, 400, 'invalid ttlMs rejected');

  const res = await fetch(`${base}/v1/sessions`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ kind: 'omp', cwd: tmp, label: 'ttl-check', ttlMs: 600 }),
  });
  assert.equal(res.status, 201);
  const session = await res.json();
  assert.ok(session.expiresAt, 'expiresAt set from ttlMs');

  const deadline = Date.now() + 6000;
  let gone = false;
  while (Date.now() < deadline) {
    const list = await fetch(`${base}/v1/sessions`, { headers: auth });
    const body = await list.json();
    if (!body.sessions.some((s) => s.id === session.id)) {
      gone = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  assert.ok(gone, 'expired session reaped within ~6s');
});

test('per-client token works and revocation applies via mtime reload', async () => {
  const clientAuth = { authorization: 'Bearer client-token' };
  const ok = await fetch(`${base}/v1/kinds`, { headers: clientAuth });
  assert.equal(ok.status, 200, 'client token accepted');

  await new Promise((r) => setTimeout(r, 100));
  writeFileSync(tokensFile, JSON.stringify({ version: 1, tokens: [] }));
  const future = new Date(Date.now() + 5000);
  utimesSync(tokensFile, future, future);

  const deadline = Date.now() + 5000;
  let revoked = false;
  while (Date.now() < deadline) {
    const res = await fetch(`${base}/v1/kinds`, { headers: clientAuth });
    if (res.status === 401) {
      revoked = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.ok(revoked, 'removed client token rejected after reload');
});

test('audit log records token labels and never token values', async () => {
  const deadline = Date.now() + 5000;
  let content = '';
  while (Date.now() < deadline) {
    if (existsSync(auditLogFile)) {
      content = readFileSync(auditLogFile, 'utf8');
      if (content.includes('"token":"grok"')) break;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.ok(content.includes('"token":"grok"'), 'audit log has grok label line');
  assert.ok(!content.includes('client-token'), 'audit log must not contain client token');
  assert.ok(!content.includes('test-token'), 'audit log must not contain env token');
});

test('claude trust preflight warns for untrusted folder, omp does not', async () => {
  const claudeRes = await fetch(`${base}/v1/sessions`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ kind: 'claude', cwd: tmp, label: 'trust-check' }),
  });
  assert.equal(claudeRes.status, 201);
  const claudeSession = await claudeRes.json();
  assert.ok(
    Array.isArray(claudeSession.warnings) &&
      claudeSession.warnings.includes('claude_folder_not_trusted'),
    'claude session carries trust warning',
  );

  const ompRes = await fetch(`${base}/v1/sessions`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ kind: 'omp', cwd: tmp, label: 'trust-omp' }),
  });
  assert.equal(ompRes.status, 201);
  const ompSession = await ompRes.json();
  assert.ok(!ompSession.warnings || ompSession.warnings.length === 0, 'omp session has no warnings');

  for (const s of [claudeSession, ompSession]) {
    const del = await fetch(`${base}/v1/sessions/${s.id}`, { method: 'DELETE', headers: auth });
    assert.equal(del.status, 204);
  }
});

test('model: omp banned fuzzy model is blocked before workspace creation', async () => {
  const createsBefore = fakeLog().filter((a) => a[0] === 'workspace' && a[1] === 'create').length;
  const { status, body } = await createSession({
    kind: 'omp',
    cwd: tmp,
    label: 'model-opus-blocked',
    model: 'opus',
  });
  assert.equal(status, 400);
  assert.equal(body.error.code, 'model_policy_blocked');
  const createsAfter = fakeLog().filter((a) => a[0] === 'workspace' && a[1] === 'create');
  assert.equal(createsAfter.length, createsBefore, 'no workspace created for a policy-blocked model');
  assert.ok(
    !createsAfter.some((a) => a.includes('model-opus-blocked')),
    'no workspace create argv for the blocked label',
  );
});

test('model: omp banned alias target is blocked by policy', async () => {
  const { status, body } = await createSession({
    kind: 'omp',
    cwd: tmp,
    label: 'model-bad-alias',
    model: 'badop',
  });
  assert.equal(status, 400);
  assert.equal(body.error.code, 'model_policy_blocked');
});

test('model: omp banned model via agentArgs override is blocked by policy', async () => {
  const { status, body } = await createSession({
    kind: 'omp',
    cwd: tmp,
    label: 'model-bad-override',
    agentArgs: ['--model', 'claude-opus-5-5'],
  });
  assert.equal(status, 400);
  assert.equal(body.error.code, 'model_policy_blocked');
  const ws = fakeLog().filter(
    (a) => a[0] === 'workspace' && a[1] === 'create' && a.includes('model-bad-override'),
  );
  assert.equal(ws.length, 0, 'no workspace created for a policy-blocked start');
});

test('model: omp fuzzy allowed model reaches agent start as --model', async () => {
  const { status, body: session } = await createSession({
    kind: 'omp',
    cwd: tmp,
    label: 'model-fuzzy',
    model: 'flash',
  });
  try {
    assert.equal(status, 201);
    const start = agentStartFor(session.name);
    const i = start.indexOf('--model');
    assert.ok(i >= 0, 'agent start carries --model');
    assert.equal(start[i + 1], 'flash');
    assert.ok(
      !session.warnings || !session.warnings.some((w) => w.startsWith('model_not_found')),
      'fuzzy flash hits the fake catalog',
    );
  } finally {
    await deleteSession(session.id);
  }
});

test('model: omp intent fast expands through aliases to a concrete model', async () => {
  const { status, body: session } = await createSession({
    kind: 'omp',
    cwd: tmp,
    label: 'model-intent-fast',
    intent: 'fast',
  });
  try {
    assert.equal(status, 201);
    const start = agentStartFor(session.name);
    const i = start.indexOf('--model');
    assert.ok(i >= 0, 'agent start carries --model');
    assert.equal(start[i + 1], 'deepseek-v4-flash');
  } finally {
    await deleteSession(session.id);
  }
});

test('model: omp undefined intent warns and starts without --model', async () => {
  const { status, body: session } = await createSession({
    kind: 'omp',
    cwd: tmp,
    label: 'model-intent-deep',
    intent: 'deep',
  });
  try {
    assert.equal(status, 201);
    assert.ok(
      Array.isArray(session.warnings) && session.warnings.includes('intent_undefined:deep'),
      'undefined intent warning present',
    );
    const start = agentStartFor(session.name);
    assert.ok(!start.includes('--model'), 'no --model flag for undefined intent');
  } finally {
    await deleteSession(session.id);
  }
});

test('model: omp unknown model warns model_not_found but still creates', async () => {
  const { status, body: session } = await createSession({
    kind: 'omp',
    cwd: tmp,
    label: 'model-unknown',
    model: 'nonexistent-xyz-123',
  });
  try {
    assert.equal(status, 201);
    assert.ok(
      Array.isArray(session.warnings) &&
        session.warnings.includes('model_not_found:nonexistent-xyz-123'),
      'model_not_found warning present',
    );
  } finally {
    await deleteSession(session.id);
  }
});

test('model: claude model passes through with no omp preflight warning', async () => {
  const { status, body: session } = await createSession({
    kind: 'claude',
    cwd: tmp,
    label: 'model-claude',
    model: 'sonnet',
  });
  try {
    assert.equal(status, 201);
    const start = agentStartFor(session.name);
    const i = start.indexOf('--model');
    assert.ok(i >= 0, 'agent start carries --model');
    assert.equal(start[i + 1], 'sonnet');
    const warnings = session.warnings ?? [];
    assert.ok(
      !warnings.some((w) => w.startsWith('model_not_found') || w === 'model_check_failed'),
      'no omp preflight warnings for claude',
    );
  } finally {
    await deleteSession(session.id);
  }
});

test('model: explicit agentArgs --model overrides resolved model exactly once', async () => {
  const { status, body: session } = await createSession({
    kind: 'omp',
    cwd: tmp,
    label: 'model-override',
    model: 'opus',
    agentArgs: ['--model', 'flash'],
  });
  try {
    assert.equal(status, 201);
    const start = agentStartFor(session.name);
    const modelFlags = start.filter((a) => a === '--model');
    assert.equal(modelFlags.length, 1, 'exactly one --model in agent start argv');
    assert.equal(start[start.indexOf('--model') + 1], 'flash');
  } finally {
    await deleteSession(session.id);
  }
});

test('models: GET /v1/models filters, claude note, and MCP herdr_list_models', async () => {
  const flashRes = await fetch(`${base}/v1/models?kind=omp&q=flash`, { headers: auth });
  assert.equal(flashRes.status, 200);
  const flash = await flashRes.json();
  assert.equal(flash.kind, 'omp');
  assert.ok(Array.isArray(flash.models) && flash.models.length > 0, 'flash models present');
  assert.ok(
    flash.models.some((m) => m.id === 'deepseek-v4-flash'),
    'deepseek-v4-flash present',
  );
  for (const m of flash.models) {
    const haystack = `${m.provider} ${m.id} ${m.selector} ${m.name}`.toLowerCase();
    assert.ok(haystack.includes('flash'), `model ${m.id} matches flash`);
  }

  const opusRes = await fetch(`${base}/v1/models?kind=omp&q=opus`, { headers: auth });
  assert.equal(opusRes.status, 200);
  const opus = await opusRes.json();
  assert.deepEqual(opus.models, [], 'banned opus models excluded from discovery');
  assert.ok(opus.excludedByPolicy >= 1, 'excludedByPolicy counts the banned opus hit');

  const allRes = await fetch(`${base}/v1/models?kind=omp`, { headers: auth });
  assert.equal(allRes.status, 200);
  const all = await allRes.json();
  assert.ok(all.excludedByPolicy >= 1, 'default list reports policy exclusions');
  for (const m of all.models) {
    assert.equal(m.allowed, true, `returned model ${m.id} is policy-allowed`);
    assert.notEqual(m.provider, 'antigravity-cli', 'no antigravity entries in default list');
    assert.ok(!`${m.provider} ${m.id}`.toLowerCase().includes('openai'), 'no openai entries in default list');
  }

  const claudeRes = await fetch(`${base}/v1/models?kind=claude`, { headers: auth });
  assert.equal(claudeRes.status, 200);
  const claudeBody = await claudeRes.json();
  assert.deepEqual(claudeBody.models, []);
  assert.ok(typeof claudeBody.note === 'string' && claudeBody.note.includes('omp'), 'claude note present');

  async function rpc(payload) {
    const res = await fetch(`${base}/mcp`, { method: 'POST', headers: auth, body: JSON.stringify(payload) });
    return { status: res.status, body: await res.json() };
  }
  const list = await rpc({ jsonrpc: '2.0', id: 90, method: 'tools/list', params: {} });
  const names = list.body.result.tools.map((t) => t.name);
  assert.ok(names.includes('herdr_list_models'), 'tools/list includes herdr_list_models');
  const startTool = list.body.result.tools.find((t) => t.name === 'herdr_start_session');
  assert.ok(startTool.inputSchema.properties.model, 'start schema has model');
  assert.deepEqual(startTool.inputSchema.properties.intent.enum, ['fast', 'balanced', 'deep']);

  const call = await rpc({
    jsonrpc: '2.0',
    id: 91,
    method: 'tools/call',
    params: { name: 'herdr_list_models', arguments: { kind: 'omp', q: 'opus' } },
  });
  assert.equal(call.status, 200);
  const text = call.body.result.content[0].text;
  const listed = JSON.parse(text);
  assert.deepEqual(listed.models, [], 'MCP list models excludes banned opus models');
  assert.ok(listed.excludedByPolicy >= 1, 'MCP excludedByPolicy counts the banned opus hit');
});

test('duplicate label gets a suffixed agent name with a warning', async () => {
  const ids = [];
  try {
    const first = await createSession({ kind: 'omp', cwd: tmp, label: 'collide-probe' });
    assert.equal(first.status, 201);
    assert.equal(first.body.name, 'collide-probe');
    ids.push(first.body.id);

    const second = await createSession({ kind: 'omp', cwd: tmp, label: 'collide-probe' });
    assert.equal(second.status, 201);
    assert.equal(second.body.name, 'collide-probe-2');
    assert.ok(
      Array.isArray(second.body.warnings) &&
        second.body.warnings.includes('agent_name_suffixed:collide-probe->collide-probe-2'),
      'second create warns that the name was suffixed',
    );
    ids.push(second.body.id);

    const third = await createSession({ kind: 'omp', cwd: tmp, label: 'collide-probe' });
    assert.equal(third.status, 201);
    assert.equal(third.body.name, 'collide-probe-3');
    assert.ok(
      Array.isArray(third.body.warnings) &&
        third.body.warnings.includes('agent_name_suffixed:collide-probe->collide-probe-3'),
      'third create warns that the name was suffixed',
    );
    ids.push(third.body.id);
  } finally {
    for (const id of ids) await deleteSession(id);
  }
});

test('prompt to a working agent is 409 agent_busy unless queue:true', async () => {
  const created = await createSession({ kind: 'omp', cwd: tmp, label: 'busy-probe' });
  assert.equal(created.status, 201);
  assert.equal(created.body.name, 'busy-probe');
  const id = created.body.id;
  const promptsFor = () =>
    fakeLog().filter((a) => a[0] === 'agent' && a[1] === 'prompt' && a[2] === 'busy-probe');
  try {
    assert.equal(promptsFor().length, 0, 'no prompt sent on create without a task');

    const liveRes = await fetch(`${base}/v1/sessions/${id}`, { headers: auth });
    assert.equal(liveRes.status, 200);
    const liveBody = await liveRes.json();
    assert.equal(liveBody.live.state, 'working', 'live state parsed from nested agent_status');

    const rejected = await fetch(`${base}/v1/sessions/${id}/prompt`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ text: 'hello' }),
    });
    assert.equal(rejected.status, 409);
    const rejectedBody = await rejected.json();
    assert.equal(rejectedBody.error.code, 'agent_busy');
    assert.equal(promptsFor().length, 0, 'busy rejection must not send a prompt');

    const queued = await fetch(`${base}/v1/sessions/${id}/prompt`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ text: 'hello', queue: true }),
    });
    assert.equal(queued.status, 200);
    assert.equal(promptsFor().length, 1, 'queue:true prompt reaches herdr');
    assert.equal(promptsFor()[0][3], 'hello');

    const mcpRes = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 92,
        method: 'tools/call',
        params: { name: 'herdr_prompt', arguments: { id, text: 'via mcp', queue: true } },
      }),
    });
    assert.equal(mcpRes.status, 200);
    const mcpBody = await mcpRes.json();
    assert.equal(mcpBody.result.isError, undefined);
    assert.equal(promptsFor().length, 2, 'MCP queue:true prompt reaches herdr');
    assert.equal(promptsFor()[1][3], 'via mcp');
  } finally {
    await deleteSession(id);
  }
});

test('omp prompt waitFor matches on output after submit without herdr --wait', async () => {
  const created = await createSession({ kind: 'omp', cwd: tmp, label: 'waitfor-match' });
  assert.equal(created.status, 201);
  const id = created.body.id;
  const name = created.body.name;
  try {
    const res = await fetch(`${base}/v1/sessions/${id}/prompt`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ text: 'produce the marker', wait: true, waitFor: 'DONE_MARKER_7', timeoutMs: 15000 }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.result.waitFor.match, 'DONE_MARKER_7');
    assert.equal(body.result.waitFor.matched, true);
    assert.equal(body.result.waitFor.timedOut, false);
    assert.equal(body.result.waitFor.unstableMatch, false);
    const prompts = fakeLog().filter((a) => a[0] === 'agent' && a[1] === 'prompt' && a[2] === name);
    assert.equal(prompts.length, 1);
    assert.ok(!prompts[0].includes('--wait'), 'waitFor submit omits herdr --wait');
  } finally {
    await deleteSession(id);
  }
});

test('omp prompt waitFor timeout returns matched:false without throwing', async () => {
  const created = await createSession({ kind: 'omp', cwd: tmp, label: 'waitfor-timeout' });
  assert.equal(created.status, 201);
  const id = created.body.id;
  const name = created.body.name;
  try {
    const res = await fetch(`${base}/v1/sessions/${id}/prompt`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ text: 'never finish', waitFor: 'NEVER_APPEARS_XYZ', timeoutMs: 2000 }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.result.waitFor.match, 'NEVER_APPEARS_XYZ');
    assert.equal(body.result.waitFor.matched, false);
    assert.equal(body.result.waitFor.timedOut, true);
    assert.equal(body.result.waitFor.unstableMatch, false);
    const prompts = fakeLog().filter((a) => a[0] === 'agent' && a[1] === 'prompt' && a[2] === name);
    assert.equal(prompts.length, 1);
    assert.ok(!prompts[0].includes('--wait'), 'waitFor submit omits herdr --wait');
  } finally {
    await deleteSession(id);
  }
});

test('omp create with task and waitFor reports match in body.prompt', async () => {
  const created = await createSession({
    kind: 'omp',
    cwd: tmp,
    label: 'waitfor-create',
    task: 'do the thing',
    wait: true,
    timeoutMs: 15000,
    waitFor: 'DONE_MARKER_7',
  });
  assert.equal(created.status, 201);
  try {
    assert.equal(created.body.prompt.waitFor.match, 'DONE_MARKER_7');
    assert.equal(created.body.prompt.waitFor.matched, true);
    assert.equal(created.body.prompt.waitFor.timedOut, false);
    assert.equal(created.body.prompt.waitFor.unstableMatch, false);
    const prompts = fakeLog().filter(
      (a) => a[0] === 'agent' && a[1] === 'prompt' && a[2] === created.body.name,
    );
    assert.equal(prompts.length, 1);
    assert.ok(!prompts[0].includes('--wait'), 'create-time waitFor submit omits herdr --wait');
  } finally {
    await deleteSession(created.body.id);
  }
});

test('omp prompt waitFor on a still-changing pane times out with unstableMatch:true', async () => {
  const created = await createSession({ kind: 'omp', cwd: tmp, label: 'unstable-probe' });
  assert.equal(created.status, 201);
  const id = created.body.id;
  const name = created.body.name;
  assert.ok(name.includes('unstable-'), `session name carries the unstable- marker: ${name}`);
  try {
    const res = await fetch(`${base}/v1/sessions/${id}/prompt`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ text: 'produce the marker while streaming', waitFor: 'DONE_MARKER_7', timeoutMs: 4000 }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.result.waitFor.match, 'DONE_MARKER_7');
    assert.equal(body.result.waitFor.matched, false);
    assert.equal(body.result.waitFor.timedOut, true);
    assert.equal(body.result.waitFor.unstableMatch, true);
    const prompts = fakeLog().filter((a) => a[0] === 'agent' && a[1] === 'prompt' && a[2] === name);
    assert.equal(prompts.length, 1);
    assert.ok(!prompts[0].includes('--wait'), 'waitFor submit omits herdr --wait');
  } finally {
    await deleteSession(id);
  }
});

test('omp prompt waitFor on a stable pane showing Working… times out with unstableMatch:true', async () => {
  const created = await createSession({ kind: 'omp', cwd: tmp, label: 'echo-probe' });
  assert.equal(created.status, 201);
  const id = created.body.id;
  const name = created.body.name;
  assert.ok(name.includes('echo-'), `session name carries the echo- marker: ${name}`);
  try {
    const res = await fetch(`${base}/v1/sessions/${id}/prompt`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ text: 'restate the marker, then keep working', waitFor: 'DONE_MARKER_7', timeoutMs: 6000 }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.result.waitFor.match, 'DONE_MARKER_7');
    assert.equal(body.result.waitFor.matched, false);
    assert.equal(body.result.waitFor.timedOut, true);
    assert.equal(body.result.waitFor.unstableMatch, true);
    const prompts = fakeLog().filter((a) => a[0] === 'agent' && a[1] === 'prompt' && a[2] === name);
    assert.equal(prompts.length, 1);
    assert.ok(!prompts[0].includes('--wait'), 'waitFor submit omits herdr --wait');
  } finally {
    await deleteSession(id);
  }
});

test('waitFor on claude is 400 on prompt and on create before workspace creation', async () => {
  const created = await createSession({ kind: 'claude', cwd: tmp, label: 'claude-waitfor' });
  assert.equal(created.status, 201);
  const id = created.body.id;
  try {
    const res = await fetch(`${base}/v1/sessions/${id}/prompt`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ text: 'hello', waitFor: 'DONE_MARKER_7' }),
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.error.code, 'validation_error');
    assert.equal(body.error.message, 'waitFor is only supported for omp sessions');
    const prompts = fakeLog().filter((a) => a[0] === 'agent' && a[1] === 'prompt' && a[2] === created.body.name);
    assert.equal(prompts.length, 0, 'rejected waitFor prompt must not reach herdr');
  } finally {
    await deleteSession(id);
  }

  const label = 'claude-waitfor-create';
  const rejected = await createSession({ kind: 'claude', cwd: tmp, label, task: 'hello', waitFor: 'DONE_MARKER_7' });
  assert.equal(rejected.status, 400);
  assert.equal(rejected.body.error.code, 'validation_error');
  assert.equal(rejected.body.error.message, 'waitFor is only supported for omp sessions');
  const creates = fakeLog().filter((a) => a[0] === 'workspace' && a[1] === 'create' && a.includes(label));
  assert.equal(creates.length, 0, 'rejected waitFor create must not create a workspace');
});

test('omp agent_prompt_stalled converts to submitted result; claude stall stays an error', async () => {
  const omp = await createSession({ kind: 'omp', cwd: tmp, label: 'stall-probe' });
  assert.equal(omp.status, 201);
  assert.ok(omp.body.name.includes('stall-'));
  const claude = await createSession({ kind: 'claude', cwd: tmp, label: 'stall-claude' });
  assert.equal(claude.status, 201);
  try {
    const res = await fetch(`${base}/v1/sessions/${omp.body.id}/prompt`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ text: 'hello stall', wait: true }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.result.stalled, true);
    assert.equal(body.result.submitted, true);
    assert.equal(body.result.code, 'agent_prompt_stalled');
    assert.match(body.result.note, /verify via herdr_read_output before resubmitting/);
    const ompPrompts = fakeLog().filter((a) => a[0] === 'agent' && a[1] === 'prompt' && a[2] === omp.body.name);
    assert.equal(ompPrompts.length, 1);
    assert.ok(ompPrompts[0].includes('--wait'), 'stall conversion came from a --wait prompt');

    const cres = await fetch(`${base}/v1/sessions/${claude.body.id}/prompt`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ text: 'hello stall', wait: true }),
    });
    assert.equal(cres.status, 502);
    const cbody = await cres.json();
    assert.equal(cbody.error.code, 'agent_prompt_stalled');
  } finally {
    await deleteSession(omp.body.id);
    await deleteSession(claude.body.id);
  }
});

function makeGitRepo(dir) {
  execSync(`git init -q ${dir}`);
  writeFileSync(path.join(dir, 'README.md'), 'hi\n');
  execSync(`git -C ${dir} -c user.email=test@example.com -c user.name=Test add -A`);
  execSync(`git -C ${dir} -c user.email=test@example.com -c user.name=Test commit -q -m init`);
}

async function mcpCall(payload) {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: payload }),
  });
  return res.json();
}

test('output cursor: snapshot, delta, empty, bogus reset, MCP fields', async () => {
  const { status, body: session } = await createSession({ kind: 'omp', cwd: tmp, label: 'cur-probe' });
  assert.equal(status, 201);
  const out1res = await fetch(`${base}/v1/sessions/${session.id}/output?lines=10`, { headers: auth });
  assert.equal(out1res.status, 200);
  const out1 = await out1res.json();
  assert.equal(out1.reset, true);
  assert.match(out1.cursor, /^cur_[0-9a-f]{12}$/);
  assert.ok(out1.text.includes('fake output for cur-probe'));

  const prompt = await fetch(`${base}/v1/sessions/${session.id}/prompt`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ text: 'one' }),
  });
  assert.equal(prompt.status, 200);

  const out2 = await (
    await fetch(`${base}/v1/sessions/${session.id}/output?lines=10&cursor=${out1.cursor}`, { headers: auth })
  ).json();
  assert.equal(out2.reset, false);
  assert.equal(out2.cursor, out1.cursor);
  assert.ok(out2.text.includes('prompt-line-1'), 'delta carries the new prompt line');
  assert.ok(!out2.text.startsWith('fake output'), 'delta does not repeat the earlier snapshot');

  const out3 = await (
    await fetch(`${base}/v1/sessions/${session.id}/output?lines=10&cursor=${out1.cursor}`, { headers: auth })
  ).json();
  assert.equal(out3.text, '');
  assert.equal(out3.reset, false);

  const bogus = await (
    await fetch(`${base}/v1/sessions/${session.id}/output?lines=10&cursor=cur_nope`, { headers: auth })
  ).json();
  assert.equal(bogus.reset, true);
  assert.ok(bogus.text.includes('fake output for cur-probe'));
  assert.ok(bogus.text.includes('prompt-line-1'));

  const mcp = await mcpCall({
    name: 'herdr_read_output',
    arguments: { id: session.id, lines: 10, cursor: out1.cursor },
  });
  const sc = mcp.result.structuredContent;
  assert.ok(sc, 'MCP read_output carries structuredContent');
  assert.equal(typeof sc.text, 'string');
  assert.equal(typeof sc.cursor, 'string');
  assert.equal(typeof sc.reset, 'boolean');

  await deleteSession(session.id);
});

test('worktree session: branch/path/cwd derivation, close removes worktree, MCP close shape', async () => {
  const repo = path.join(tmp, 'wt-repo');
  makeGitRepo(repo);
  const toplevel = execSync(`git -C ${repo} rev-parse --show-toplevel`).toString().trim();
  const { status, body: session } = await createSession({
    kind: 'omp',
    cwd: repo,
    worktree: true,
    label: 'wt-probe',
  });
  assert.equal(status, 201, JSON.stringify(session));
  assert.equal(session.worktree.branch, 'herdr/wt-probe');
  assert.equal(session.worktree.repoRoot, toplevel);
  assert.equal(session.worktree.path, `${toplevel}-herdr-wt-probe`);
  assert.equal(session.cwd, session.worktree.path);

  const creates = fakeLog().filter((a) => a[0] === 'worktree' && a[1] === 'create');
  assert.ok(
    creates.some(
      (a) =>
        a[a.indexOf('--branch') + 1] === 'herdr/wt-probe' &&
        a[a.indexOf('--path') + 1] === `${toplevel}-herdr-wt-probe`,
    ),
    'fake log shows worktree create with --branch/--path',
  );

  await deleteSession(session.id);
  const removes = fakeLog().filter((a) => a[0] === 'worktree' && a[1] === 'remove');
  assert.ok(
    removes.some((a) => a[a.indexOf('--workspace') + 1] === session.workspaceId),
    'fake log shows worktree remove for the session workspace',
  );

  const second = await createSession({ kind: 'omp', cwd: repo, worktree: true, label: 'wt-probe2' });
  assert.equal(second.status, 201, JSON.stringify(second.body));
  const mcp = await mcpCall({
    name: 'herdr_close_session',
    arguments: { id: second.body.id },
  });
  const sc = mcp.result.structuredContent;
  assert.equal(sc.closed, true);
  assert.equal(sc.worktree.branch, 'herdr/wt-probe2');
  assert.equal(sc.worktree.path, `${toplevel}-herdr-wt-probe2`);
  assert.equal(sc.worktree.removed, true);
});

test('worktree dirty close falls back to workspace close and drops the record', async () => {
  const repo = path.join(tmp, 'wt-dirty-repo');
  makeGitRepo(repo);
  const { status, body: session } = await createSession({
    kind: 'omp',
    cwd: repo,
    worktree: true,
    label: 'wt-dirty',
  });
  assert.equal(status, 201, JSON.stringify(session));
  await deleteSession(session.id);

  const log = fakeLog();
  const removeIdx = log.findIndex(
    (a) => a[0] === 'worktree' && a[1] === 'remove' && a.includes(session.workspaceId),
  );
  assert.ok(removeIdx >= 0, 'worktree remove attempted');
  const closeIdx = log.findIndex(
    (a, i) => i > removeIdx && a[0] === 'workspace' && a[1] === 'close' && a[2] === session.workspaceId,
  );
  assert.ok(closeIdx > removeIdx, 'workspace close fallback follows the failed remove');

  const gone = await fetch(`${base}/v1/sessions/${session.id}`, { headers: auth });
  assert.equal(gone.status, 404);
});

async function spawnDedicated(envExtra) {
  const port = await freePort();
  const child = spawn(process.execPath, [serverTs], {
    cwd: root,
    env: {
      ...process.env,
      HERDR_BIN: fakeHerdr,
      FAKE_HERDR_LOG: logFile,
      HERDR_BRIDGE_TOKEN: TOKEN,
      HERDR_BRIDGE_OMP_BIN: fakeOmp,
      HERDR_BRIDGE_ROOTS: tmp,
      HERDR_BRIDGE_PORT: String(port),
      ...envExtra,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const childBase = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 10000;
  let healthy = false;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${childBase}/healthz`);
      if (res.ok) { healthy = true; break; }
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(healthy, 'dedicated server becomes healthy');
  return { child, childBase };
}

test('HERDR_BRIDGE_MAX_SESSIONS caps creates with 429 until a slot frees', async () => {
  const { child, childBase } = await spawnDedicated({
    HERDR_BRIDGE_MAX_SESSIONS: '1',
    HERDR_BRIDGE_STATE_FILE: path.join(tmp, 'max-test', 'sessions.json'),
    HERDR_BRIDGE_TOKENS_FILE: path.join(tmp, 'max-test', 'tokens.json'),
    HERDR_BRIDGE_AUDIT_LOG: path.join(tmp, 'max-test', 'audit.log'),
  });
  try {
    const mk = (label) =>
      fetch(`${childBase}/v1/sessions`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ kind: 'omp', cwd: tmp, label }),
      });
    const first = await mk('cap-one');
    assert.equal(first.status, 201);
    const firstBody = await first.json();

    const second = await mk('cap-two');
    assert.equal(second.status, 429);
    const secondBody = await second.json();
    assert.equal(secondBody.error.code, 'max_sessions_reached');

    const del = await fetch(`${childBase}/v1/sessions/${firstBody.id}`, { method: 'DELETE', headers: auth });
    assert.equal(del.status, 204);

    const third = await mk('cap-three');
    assert.equal(third.status, 201);
    const thirdBody = await third.json();
    await fetch(`${childBase}/v1/sessions/${thirdBody.id}`, { method: 'DELETE', headers: auth });
  } finally {
    child.kill('SIGTERM');
  }
});

test('boot reconcile drops sessions whose workspace is gone and audits reconcile_drop', async () => {
  const dir = path.join(tmp, 'reconcile-test');
  mkdirSync(dir, { recursive: true });
  const state2 = path.join(dir, 'sessions.json');
  const nowIso = new Date().toISOString();
  writeFileSync(
    state2,
    JSON.stringify(
      [
        {
          id: 'sess-ghost1',
          name: 'ghost',
          kind: 'omp',
          mode: 'plain',
          cwd: tmp,
          label: 'ghost',
          workspaceId: 'w-gone',
          paneId: 'w-gone:p1',
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      ],
      null,
      2,
    ) + '\n',
  );
  const audit2 = path.join(dir, 'audit.log');
  const { child, childBase } = await spawnDedicated({
    HERDR_BRIDGE_STATE_FILE: state2,
    HERDR_BRIDGE_TOKENS_FILE: path.join(dir, 'tokens.json'),
    HERDR_BRIDGE_AUDIT_LOG: audit2,
  });
  try {
    const deadline = Date.now() + 5000;
    let sessions = null;
    while (Date.now() < deadline) {
      const res = await fetch(`${childBase}/v1/sessions`, { headers: auth });
      const body = await res.json();
      sessions = body.sessions;
      if (Array.isArray(sessions) && sessions.length === 0) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.deepEqual(sessions, [], 'ghost session reconciled away at boot');

    let content = '';
    const auditDeadline = Date.now() + 5000;
    while (Date.now() < auditDeadline) {
      if (existsSync(audit2)) {
        content = readFileSync(audit2, 'utf8');
        if (content.includes('reconcile_drop') && content.includes('sess-ghost1')) break;
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.ok(content.includes('reconcile_drop'), 'audit records reconcile_drop');
    assert.ok(content.includes('sess-ghost1'), 'audit records the dropped session id');
  } finally {
    child.kill('SIGTERM');
  }
});

test('output cursor on a redraw pane: middle lines delta, repeated STATUS tail excluded', async () => {
  const { status, body: session } = await createSession({ kind: 'omp', cwd: tmp, label: 'redraw-probe' });
  assert.equal(status, 201);
  const first = await (
    await fetch(`${base}/v1/sessions/${session.id}/output?lines=10`, { headers: auth })
  ).json();
  assert.equal(first.reset, true);
  assert.match(first.cursor, /^cur_[0-9a-f]{12}$/);
  assert.ok(first.text.includes('fake output for redraw-probe'));
  assert.ok(first.text.includes('STATUS LINE'));

  const prompt = await fetch(`${base}/v1/sessions/${session.id}/prompt`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ text: 'one' }),
  });
  assert.equal(prompt.status, 200);

  const delta = await (
    await fetch(`${base}/v1/sessions/${session.id}/output?lines=10&cursor=${first.cursor}`, { headers: auth })
  ).json();
  assert.equal(delta.reset, false);
  assert.equal(delta.cursor, first.cursor);
  assert.ok(delta.text.includes('prompt-line-1'), 'delta carries the inserted prompt line');
  assert.ok(!delta.text.includes('STATUS LINE'), 'repeated status tail is excluded from the delta');
  assert.ok(!delta.text.includes('fake output'), 'dropped head line is not re-sent');

  await deleteSession(session.id);
});
