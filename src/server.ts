// herdr-bridge entrypoint: loopback HTTP REST (/v1/*) + MCP (/mcp).
// Bind 127.0.0.1 only. Tailscale Serve publishes it to the tailnet; the
// bearer token is the only application-level auth.
import * as http from 'node:http';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { HerdrError, runHerdrText } from './herdr.ts';
import {
  HttpError,
  KINDS,
  SessionStore,
  closeSession,
  focusSession,
  herdrStatus,
  liveInfo,
  promptSession,
  readOutput,
  requireSession,
  sendKeys,
  startSession,
  stateFilePath,
  waitSession,
} from './sessions.ts';
import type { StartSessionInput } from './sessions.ts';
import { handleMcpMessage } from './mcp.ts';

const envToken = process.env.HERDR_BRIDGE_TOKEN || '';
const allowInsecure = process.env.HERDR_BRIDGE_ALLOW_INSECURE_LOOPBACK === '1';
let effectiveToken = envToken;
const store = new SessionStore(stateFilePath());

// Local auth is fail-closed: without HERDR_BRIDGE_TOKEN the server loads or
// generates a token file next to the session state (mode 0600, dir 0700).
// The token value is never printed; only its file path may go to stderr.
function tokenFilePath(): string {
  return (
    process.env.HERDR_BRIDGE_TOKEN_FILE || path.join(path.dirname(stateFilePath()), 'token')
  );
}

function loadOrGenerateToken(): string {
  const file = tokenFilePath();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  try {
    const existing = fs.readFileSync(file, 'utf8').trim();
    if (existing) {
      try {
        fs.chmodSync(file, 0o600);
      } catch {}
      return existing;
    }
  } catch {}
  const generated = randomBytes(32).toString('hex');
  fs.writeFileSync(file, generated + '\n', { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return generated;
}

function tokenOk(provided: string): boolean {
  if (!effectiveToken) return allowInsecure;
  // Hash both sides so timingSafeEqual always sees equal-length buffers.
  const a = createHash('sha256').update(provided).digest();
  const b = createHash('sha256').update(effectiveToken).digest();
  return timingSafeEqual(a, b);
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
  res.end(payload);
}

function sendError(res: http.ServerResponse, err: unknown): void {
  if (err instanceof HttpError) {
    sendJson(res, err.status, { error: { code: err.code, message: err.message } });
    return;
  }
  if (err instanceof HerdrError) {
    const status = err.code === 'agent_blocked' || err.code === 'agent_not_ready' ? 409 : 502;
    sendJson(res, status, { error: { code: err.code, message: err.message } });
    return;
  }
  sendJson(res, 500, { error: { code: 'internal_error', message: String(err) } });
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 1024 * 1024) throw new HttpError(400, 'invalid_json', 'request body too large');
    chunks.push(chunk as Buffer);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new HttpError(400, 'invalid_json', 'JSON body must be an object');
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(400, 'invalid_json', 'request body is not valid JSON');
  }
}

function clampLines(value: string | null): number {
  const n = value ? Number.parseInt(value, 10) : 120;
  if (!Number.isFinite(n)) return 120;
  return Math.min(1000, Math.max(1, n));
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = url.pathname;
    const method = req.method || 'GET';

    if (method === 'GET' && pathname === '/healthz') {
      let herdr = false;
      try {
        await runHerdrText(['--version'], 5000);
        herdr = true;
      } catch {
        herdr = false;
      }
      sendJson(res, 200, { ok: true, herdr });
      return;
    }

    const auth = req.headers.authorization || '';
    const provided = auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : '';
    if (!tokenOk(provided)) {
      sendJson(res, 401, { error: { code: 'unauthorized', message: 'missing or invalid bearer token' } });
      return;
    }

    if (pathname === '/mcp') {
      if (method === 'GET') {
        sendJson(res, 405, { error: { code: 'method_not_allowed', message: 'use POST /mcp' } });
        return;
      }
      if (method !== 'POST') {
        sendJson(res, 405, { error: { code: 'method_not_allowed', message: 'use POST /mcp' } });
        return;
      }
      let msg: unknown;
      try {
        msg = JSON.parse(await readBodyRaw(req));
      } catch {
        sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } });
        return;
      }
      const response = await handleMcpMessage(store, msg);
      if (response === null) {
        res.writeHead(202);
        res.end();
        return;
      }
      sendJson(res, 200, response);
      return;
    }

    const segments = pathname.split('/').filter(Boolean);
    if (segments[0] !== 'v1') {
      sendJson(res, 404, { error: { code: 'not_found', message: `unknown route: ${method} ${pathname}` } });
      return;
    }

    if (method === 'GET' && segments.length === 2 && segments[1] === 'status') {
      sendJson(res, 200, await herdrStatus());
      return;
    }

    if (method === 'GET' && segments.length === 2 && segments[1] === 'kinds') {
      sendJson(res, 200, {
        kinds: Object.values(KINDS).map((k) => ({ kind: k.kind, herdrKind: k.herdrKind, label: k.label })),
      });
      return;
    }

    if (segments[1] === 'sessions') {
      if (method === 'POST' && segments.length === 2) {
        const body = await readJsonBody(req);
        const { session, created, promptResult } = await startSession(
          store,
          body as unknown as StartSessionInput,
        );
        sendJson(res, created ? 201 : 200, {
          ...session,
          ...(promptResult !== undefined ? { prompt: promptResult } : {}),
        });
        return;
      }
      if (method === 'GET' && segments.length === 2) {
        const sessions = [];
        for (const s of store.sessions) sessions.push({ ...s, liveState: (await liveInfo(s)).state });
        sendJson(res, 200, { sessions });
        return;
      }
      if (segments.length >= 3) {
        const id = decodeURIComponent(segments[2]);
        const action = segments[3];
        if (method === 'GET' && segments.length === 3) {
          const session = requireSession(store, id);
          sendJson(res, 200, { ...session, live: await liveInfo(session) });
          return;
        }
        if (method === 'DELETE' && segments.length === 3) {
          const session = requireSession(store, id);
          await closeSession(store, session);
          res.writeHead(204);
          res.end();
          return;
        }
        if (method === 'POST' && action === 'prompt' && segments.length === 4) {
          const session = requireSession(store, id);
          const body = await readJsonBody(req);
          const result = await promptSession(store, session, {
            text: typeof body.text === 'string' ? body.text : '',
            mode: typeof body.mode === 'string' ? body.mode : undefined,
            wait: body.wait === true,
            timeoutMs: typeof body.timeoutMs === 'number' ? body.timeoutMs : undefined,
          });
          sendJson(res, 200, { result });
          return;
        }
        if (method === 'GET' && action === 'output' && segments.length === 4) {
          const session = requireSession(store, id);
          const text = await readOutput(session, clampLines(url.searchParams.get('lines')));
          sendJson(res, 200, { text });
          return;
        }
        if (method === 'POST' && action === 'wait' && segments.length === 4) {
          const session = requireSession(store, id);
          const body = await readJsonBody(req);
          const result = await waitSession(session, {
            timeoutMs: typeof body.timeoutMs === 'number' ? body.timeoutMs : undefined,
            states: Array.isArray(body.states) ? (body.states as string[]) : undefined,
          });
          sendJson(res, 200, { result });
          return;
        }
        if (method === 'POST' && action === 'focus' && segments.length === 4) {
          const session = requireSession(store, id);
          const result = await focusSession(session);
          sendJson(res, 200, { result });
          return;
        }
        if (method === 'POST' && action === 'keys' && segments.length === 4) {
          const session = requireSession(store, id);
          const body = await readJsonBody(req);
          const result = await sendKeys(session, body.keys as string[]);
          sendJson(res, 200, { result });
          return;
        }
      }
    }

    sendJson(res, 404, { error: { code: 'not_found', message: `unknown route: ${method} ${pathname}` } });
  } catch (err) {
    sendError(res, err);
  }
});

async function readBodyRaw(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 4 * 1024 * 1024) throw new HttpError(400, 'invalid_json', 'request body too large');
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function main(): void {
  if (!envToken && !allowInsecure) {
    effectiveToken = loadOrGenerateToken();
    if (process.env.HERDR_BRIDGE_SHOW_TOKEN_PATH !== '0') {
      console.error(`herdr-bridge: token file: ${tokenFilePath()}`);
    }
  } else if (!envToken && allowInsecure) {
    console.error(
      'herdr-bridge: WARNING HERDR_BRIDGE_ALLOW_INSECURE_LOOPBACK=1 disables auth (loopback test mode only)',
    );
  }
  const port = Number.parseInt(process.env.HERDR_BRIDGE_PORT || '7717', 10);
  // Hard-coded loopback bind. Never 0.0.0.0; no env override widens this.
  server.listen(port, '127.0.0.1', () => {
    console.log(`herdr-bridge listening on http://127.0.0.1:${port} (state: ${stateFilePath()})`);
  });
}

const entry = process.argv[1];
if (entry && import.meta.url === new URL(`file://${entry}`).href) {
  main();
}
