// Integration test: real HTTP/MCP surface against a fake `herdr` binary.
// No network beyond loopback, no real herdr server.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import * as net from 'node:net';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fakeHerdr = path.join(root, 'tests', 'fixtures', 'fake-herdr.mjs');
const serverTs = path.join(root, 'src', 'server.ts');

let server;
let base;
let tmp;
let logFile;
let stateFile;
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
      FAKE_HERDR_LOG: logFile,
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
