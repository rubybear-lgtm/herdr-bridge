// herdr-bridge entrypoint: loopback HTTP REST (/v1/*) + MCP (/mcp).
// Bind 127.0.0.1 only. Tailscale Serve publishes it to the tailnet; the
// bearer token is the application-level auth, with an opt-in exception
// for Serve-injected Tailscale identity (HERDR_BRIDGE_TRUST_TAILSCALE_USER).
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
  listModels,
  liveInfo,
  promptSession,
  readOutputWithCursor,
  reapExpiredSessions,
  reconcileSessions,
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
// Opt-in Tailscale identity trust, off by default (empty allowlist).
// Comma-separated Tailscale user logins, matched case-insensitively.
const trustedTailscaleUsers = new Set(
  (process.env.HERDR_BRIDGE_TRUST_TAILSCALE_USER || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean),
);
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

interface TokenEntry {
  id: string;
  label: string;
  hash: string;
  createdAt: string;
  revokedAt?: string;
  lastUsedAt?: string;
}

interface TokenStoreFile {
  version: number;
  tokens: TokenEntry[];
}

interface AuditCtx {
  token: string;
  method: string;
  pathname: string;
  sessionId?: string;
  errorCode?: string;
}

type AuditRes = http.ServerResponse & { auditCtx?: AuditCtx };

function tokensFilePath(): string {
  return (
    process.env.HERDR_BRIDGE_TOKENS_FILE || path.join(path.dirname(stateFilePath()), 'tokens.json')
  );
}

function auditLogPath(): string {
  return (
    process.env.HERDR_BRIDGE_AUDIT_LOG || path.join(path.dirname(stateFilePath()), 'audit.log')
  );
}

function loadTokenStore(): TokenStoreFile {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(tokensFilePath(), 'utf8'));
    if (parsed && typeof parsed === 'object' && Array.isArray((parsed as TokenStoreFile).tokens)) {
      return parsed as TokenStoreFile;
    }
  } catch {}
  return { version: 1, tokens: [] };
}

function saveTokenStore(data: TokenStoreFile): void {
  const file = tokensFilePath();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
  try {
    fs.chmodSync(file, 0o600);
  } catch {}
}

// Cache keyed by mtime so token revocation via the local CLI applies
// without a server restart.
let tokenStoreCache: { mtimeMs: number; store: TokenStoreFile } | null = null;

function loadTokenStoreCached(): TokenStoreFile {
  let mtimeMs = 0;
  try {
    mtimeMs = fs.statSync(tokensFilePath()).mtimeMs;
  } catch {}
  if (tokenStoreCache && tokenStoreCache.mtimeMs === mtimeMs && mtimeMs !== 0) {
    return tokenStoreCache.store;
  }
  const storeData = loadTokenStore();
  tokenStoreCache = { mtimeMs, store: storeData };
  return storeData;
}

function seedLocalToken(token: string): void {
  try {
    const data = loadTokenStore();
    if (data.tokens.length === 0) {
      data.tokens.push({
        id: randomBytes(16).toString('hex'),
        label: 'local',
        hash: createHash('sha256').update(token).digest('hex'),
        createdAt: new Date().toISOString(),
      });
      saveTokenStore(data);
      tokenStoreCache = null;
    }
  } catch {}
}

function hashEqual(provided: string, expectedHashHex: string): boolean {
  try {
    const a = createHash('sha256').update(provided).digest();
    const b = Buffer.from(expectedHashHex, 'hex');
    return b.length === a.length && timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

function resolveTokenLabel(provided: string): string | null {
  if (envToken && provided) {
    const a = createHash('sha256').update(provided).digest();
    const b = createHash('sha256').update(envToken).digest();
    if (timingSafeEqual(a, b)) return 'env';
  }
  if (provided) {
    const data = loadTokenStoreCached();
    for (const entry of data.tokens) {
      if (entry.revokedAt) continue;
      if (hashEqual(provided, entry.hash)) {
        entry.lastUsedAt = new Date().toISOString();
        return entry.label;
      }
    }
    if (effectiveToken && !envToken) {
      const a = createHash('sha256').update(provided).digest();
      const b = createHash('sha256').update(effectiveToken).digest();
      if (timingSafeEqual(a, b)) return 'local';
    }
  }
  if (!effectiveToken && allowInsecure) return 'none';
  return null;
}

function writeAudit(entry: Record<string, unknown>): void {
  try {
    const file = auditLogPath();
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.appendFileSync(file, JSON.stringify(entry) + '\n', { mode: 0o600 });
    try {
      fs.chmodSync(file, 0o600);
    } catch {}
  } catch {}
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const auditRes = res as AuditRes;
  const ctx = auditRes.auditCtx;
  if (ctx && body && typeof body === 'object' && 'error' in body) {
    const err: unknown = body.error;
    if (err && typeof err === 'object' && 'code' in err && typeof err.code === 'string') {
      ctx.errorCode = err.code;
    }
  }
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
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  const pathname = url.pathname;
  const method = req.method || 'GET';
  const preSegments = pathname.split('/').filter(Boolean);
  const auditCtx: AuditCtx = {
    token: pathname === '/healthz' ? 'none' : 'unauthenticated',
    method,
    pathname,
    ...(preSegments[0] === 'v1' && preSegments[1] === 'sessions' && preSegments[2]
      ? { sessionId: decodeURIComponent(preSegments[2]) }
      : {}),
  };
  const auditRes = res as AuditRes;
  auditRes.auditCtx = auditCtx;
  res.on('finish', () => {
    writeAudit({
      ts: new Date().toISOString(),
      ...auditCtx,
      status: res.statusCode,
      ...(auditCtx.errorCode ? { errorCode: auditCtx.errorCode } : {}),
    });
  });
  try {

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
    // Bearer resolution runs first (existing labels win, and the
    // insecure-loopback 'none' bypass inside it keeps its precedence).
    // Tailscale identity is consulted only after bearer fails.
    let tokenLabel = resolveTokenLabel(provided);
    if (!tokenLabel && trustedTailscaleUsers.size > 0) {
      const rawLogin = req.headers['tailscale-user-login'];
      const login = (Array.isArray(rawLogin) ? rawLogin[0] : rawLogin)?.trim() ?? '';
      if (login && trustedTailscaleUsers.has(login.toLowerCase())) {
        tokenLabel = `tailscale:${login}`;
      }
    }
    if (!tokenLabel) {
      sendJson(res, 401, { error: { code: 'unauthorized', message: 'missing or invalid bearer token' } });
      return;
    }
    auditCtx.token = tokenLabel;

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

    if (method === 'GET' && segments.length === 2 && segments[1] === 'models') {
      sendJson(
        res,
        200,
        await listModels(
          url.searchParams.get('kind') ?? 'omp',
          url.searchParams.get('q') ?? undefined,
        ),
      );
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
        const result = await startSession(store, body as unknown as StartSessionInput);
        const { session, created, promptResult, blocked, error, warnings } = result;
        if (blocked) {
          sendJson(res, 202, {
            ...session,
            created: true,
            blocked: true,
            error,
            ...(warnings && warnings.length ? { warnings } : {}),
          });
          return;
        }
        sendJson(res, created ? 201 : 200, {
          ...session,
          ...(warnings && warnings.length ? { warnings } : {}),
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
            queue: body.queue === true,
            waitFor: typeof body.waitFor === 'string' ? body.waitFor : undefined,
          });
          sendJson(res, 200, { result });
          return;
        }
        if (method === 'GET' && action === 'output' && segments.length === 4) {
          const session = requireSession(store, id);
          const cursorParam = url.searchParams.get('cursor');
          const out = await readOutputWithCursor(
            session,
            clampLines(url.searchParams.get('lines')),
            cursorParam ? cursorParam : undefined,
          );
          sendJson(res, 200, { text: out.text, cursor: out.cursor, reset: out.reset });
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
    seedLocalToken(effectiveToken);
    if (process.env.HERDR_BRIDGE_SHOW_TOKEN_PATH !== '0') {
      console.error(`herdr-bridge: token file: ${tokenFilePath()}`);
    }
  } else if (!envToken && allowInsecure) {
    console.error(
      'herdr-bridge: WARNING HERDR_BRIDGE_ALLOW_INSECURE_LOOPBACK=1 disables auth (loopback test mode only)',
    );
  }
  const reapRaw = process.env.HERDR_BRIDGE_REAP_INTERVAL_MS;
  const reapMs = reapRaw === undefined ? 60000 : Number(reapRaw);
  if (Number.isFinite(reapMs) && reapMs > 0) {
    const timer = setInterval(async () => {
      try {
        const { reaped, failed } = await reapExpiredSessions(store);
        for (const sessionId of reaped) {
          writeAudit({
            ts: new Date().toISOString(),
            token: 'system',
            action: 'reap',
            sessionId,
            result: 'closed',
          });
        }
        for (const sessionId of failed) {
          writeAudit({
            ts: new Date().toISOString(),
            token: 'system',
            action: 'reap',
            sessionId,
            result: 'close_failed_removed',
          });
        }
      } catch {}
    }, reapMs);
    timer.unref();
  }
  const port = Number.parseInt(process.env.HERDR_BRIDGE_PORT || '7717', 10);
  // Hard-coded loopback bind. Never 0.0.0.0; no env override widens this.
  server.listen(port, '127.0.0.1', () => {
    console.log(`herdr-bridge listening on http://127.0.0.1:${port} (state: ${stateFilePath()})`);
    if (store.sessions.length > 0) {
      void reconcileSessions(store)
        .then((dropped) => {
          for (const sessionId of dropped) {
            writeAudit({
              ts: new Date().toISOString(),
              token: 'system',
              action: 'reconcile_drop',
              sessionId,
              result: 'orphaned',
            });
          }
        })
        .catch(() => {});
    }
  });
}

const entry = process.argv[1];
if (entry && import.meta.url === new URL(`file://${entry}`).href) {
  main();
}
