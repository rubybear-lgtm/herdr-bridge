// Domain model: KINDS registry, session record + JSON-file store, and the
// start/prompt/close workflow built on the herdr adapter.
// Model the Domain: one registry entry adds a kind; one record shape carries
// a session end to end. Boundary Discipline: validation lives here at the
// HTTP/MCP edge; internal callers trust these types.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { HerdrError, runHerdr, runHerdrText, spawnHerdrServer } from './herdr.ts';

export interface KindDef {
  kind: string;
  herdrKind: string;
  label: string;
}

export const KINDS: Record<string, KindDef> = {
  claude: { kind: 'claude', herdrKind: 'claude', label: 'Claude Code' },
  omp: { kind: 'omp', herdrKind: 'omp', label: 'OMP' },
};

export type Mode = 'poteto' | 'plain';

export interface Session {
  id: string;
  name: string;
  kind: string;
  mode: Mode;
  cwd: string;
  label: string;
  workspaceId: string;
  paneId: string;
  tabId?: string;
  idempotencyKey?: string;
  createdAt: string;
  updatedAt: string;
  expiresAt?: string;
}

export interface StartSessionInput {
  kind: string;
  cwd: string;
  task?: string;
  label?: string;
  mode?: Mode;
  idempotencyKey?: string;
  wait?: boolean;
  timeoutMs?: number;
  ttlMs?: number;
  agentArgs?: string[];
  focus?: boolean;
}

export class HttpError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
  }
}

export class SessionStore {
  file: string;
  sessions: Session[];
  constructor(file: string) {
    this.file = file;
    this.sessions = [];
    try {
      const raw = fs.readFileSync(file, 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) this.sessions = parsed as Session[];
      else if (parsed && Array.isArray(parsed.sessions)) this.sessions = parsed.sessions;
    } catch {
      // Missing or unreadable state file starts empty.
    }
  }
  get(id: string): Session | undefined {
    return this.sessions.find((s) => s.id === id);
  }
  getByIdempotencyKey(key: string): Session | undefined {
    return this.sessions.find((s) => s.idempotencyKey === key);
  }
  add(session: Session): void {
    this.sessions.push(session);
    this.save();
  }
  remove(id: string): void {
    this.sessions = this.sessions.filter((s) => s.id !== id);
    this.save();
  }
  touch(session: Session): void {
    session.updatedAt = new Date().toISOString();
    this.save();
  }
  /** Atomic save: write a sibling temp file, then rename over the target. */
  save(): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(this.sessions, null, 2) + '\n');
    fs.renameSync(tmp, this.file);
  }
}

export function stateFilePath(): string {
  return (
    process.env.HERDR_BRIDGE_STATE_FILE ||
    path.join(os.homedir(), '.local', 'state', 'herdr-bridge', 'sessions.json')
  );
}

export function allowedRoots(): string[] {
  const raw = process.env.HERDR_BRIDGE_ROOTS;
  const roots = raw
    ? raw.split(':').filter(Boolean)
    : [path.join(os.homedir(), 'Documents', 'dev')];
  return roots.map((r) => path.resolve(r));
}

export function validateCwd(cwd: unknown): string {
  if (typeof cwd !== 'string' || !cwd) {
    throw new HttpError(400, 'validation_error', 'cwd is required and must be a string');
  }
  if (!path.isAbsolute(cwd)) {
    throw new HttpError(400, 'invalid_cwd', `cwd must be absolute: ${cwd}`);
  }
  const resolved = path.resolve(cwd);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw new HttpError(400, 'invalid_cwd', `cwd does not exist: ${cwd}`);
  }
  if (!stat.isDirectory()) {
    throw new HttpError(400, 'invalid_cwd', `cwd is not a directory: ${cwd}`);
  }
  const under = allowedRoots().some(
    (root) => resolved === root || resolved.startsWith(root + path.sep),
  );
  if (!under) {
    throw new HttpError(
      400,
      'cwd_outside_roots',
      `cwd ${resolved} is outside HERDR_BRIDGE_ROOTS (${allowedRoots().join(':')})`,
    );
  }
  return resolved;
}

const NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/;

function randomSuffix(): string {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  for (let i = 0; i < 6; i++) out += chars[Math.floor(Math.random() * chars.length)];
  return out;
}

export function sanitizeAgentName(label: string | undefined, kind: string): string {
  if (label) {
    let s = label
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+/, '')
      .replace(/-+$/, '')
      .slice(0, 32);
    if (s && !/^[a-z]/.test(s)) s = `hb-${s}`.slice(0, 32);
    if (s && NAME_RE.test(s)) return s;
  }
  return `hb-${kind}-${randomSuffix()}`.slice(0, 32);
}

export const POTETO_PREAMBLE =
  'poteto-mode pinned. Every turn follows skill://poteto-mode (playbook router + principles index). Unpin with /poteto-mode off.\n\n';

export function buildPromptText(text: string, mode?: string): string {
  return mode === 'poteto' ? POTETO_PREAMBLE + text : text;
}

/** Ensure the herdr server answers; spawn it detached if it is not running. */
export async function ensureHerdrServer(): Promise<void> {
  try {
    await runHerdr(['workspace', 'list'], 5000);
    return;
  } catch (err) {
    if (!(err instanceof HerdrError) || err.code !== 'server_not_running') throw err;
  }
  spawnHerdrServer();
  const deadline = Date.now() + 10000;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      await runHerdr(['workspace', 'list'], 5000);
      return;
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  throw lastErr instanceof Error ? lastErr : new HerdrError('server_not_running', 'herdr server did not start');
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

function pick(record: Record<string, unknown> | undefined, keys: string[]): string | undefined {
  if (!record) return undefined;
  for (const k of keys) {
    const v = record[k];
    if (typeof v === 'string' && v) return v;
    if (typeof v === 'number') return String(v);
  }
  return undefined;
}

// Envelope casings differ across herdr versions; normalize only at this boundary.
function parseWorkspaceCreate(result: unknown): { workspaceId: string; paneId: string; tabId?: string } {
  const root = asRecord(result);
  const workspaceId =
    pick(asRecord(root?.workspace), ['workspace_id', 'workspaceId']) ??
    pick(root, ['workspace_id', 'workspaceId']);
  const paneId =
    pick(asRecord(root?.root_pane), ['pane_id', 'paneId']) ??
    pick(asRecord(root?.rootPane), ['pane_id', 'paneId']) ??
    pick(root, ['pane_id', 'root_pane_id', 'rootPaneId']);
  const tabId =
    pick(asRecord(root?.root_tab), ['tab_id', 'tabId']) ??
    pick(asRecord(root?.rootTab), ['tab_id', 'tabId']) ??
    pick(root, ['tab_id']);
  if (!workspaceId || !paneId) {
    throw new HerdrError('invalid_response', `cannot parse workspace create result: ${JSON.stringify(result)}`);
  }
  const out: { workspaceId: string; paneId: string; tabId?: string } = {
    workspaceId: String(workspaceId),
    paneId: String(paneId),
  };
  if (tabId) out.tabId = String(tabId);
  return out;
}

/** Claude trust preflight: warn (never block) when the folder is untrusted. */
function claudeTrustWarnings(cwd: string): string[] {
  try {
    const configPath =
      process.env.HERDR_BRIDGE_CLAUDE_CONFIG || path.join(os.homedir(), '.claude.json');
    const parsed: unknown = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    const projects = asRecord(parsed)?.projects;
    const project = asRecord(projects)?.[cwd];
    if (project?.hasTrustDialogAccepted !== true) return ['claude_folder_not_trusted'];
  } catch {
    // Any read/parse failure means no warning.
  }
  return [];
}

export interface StartSessionResult {
  session: Session;
  created: boolean;
  promptResult?: unknown;
  blocked?: boolean;
  error?: { code: string; message: string };
  warnings?: string[];
}

export async function startSession(
  store: SessionStore,
  input: StartSessionInput,
): Promise<StartSessionResult> {
  const kindDef = KINDS[input.kind];
  if (!kindDef) {
    throw new HttpError(
      400,
      'validation_error',
      `unknown kind ${JSON.stringify(input.kind)}; expected one of ${Object.keys(KINDS).join(', ')}`,
    );
  }
  if (input.ttlMs !== undefined && (!Number.isFinite(input.ttlMs) || input.ttlMs <= 0)) {
    throw new HttpError(400, 'validation_error', 'ttlMs must be a finite number > 0');
  }
  const cwd = validateCwd(input.cwd);
  const mode: Mode = input.mode === 'poteto' ? 'poteto' : 'plain';

  // Make Operations Idempotent: a replayed key returns the existing session
  // without creating a second herdr workspace.
  if (input.idempotencyKey) {
    const existing = store.getByIdempotencyKey(input.idempotencyKey);
    if (existing) {
      if (input.focus) await focusSession(existing).catch(() => {});
      return { session: existing, created: false };
    }
  }

  await ensureHerdrServer();

  const name = sanitizeAgentName(input.label, input.kind);
  const label = input.label || name;
  const created = await runHerdr(
    ['workspace', 'create', '--cwd', cwd, '--label', label, input.focus ? '--focus' : '--no-focus'],
    30000,
  );
  const { workspaceId, paneId, tabId } = parseWorkspaceCreate(created);
  const now = new Date().toISOString();
  const session: Session = {
    id: `sess-${randomUUID().slice(0, 8)}`,
    name,
    kind: input.kind,
    mode,
    cwd,
    label,
    workspaceId,
    paneId,
    ...(tabId ? { tabId } : {}),
    ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
    createdAt: now,
    updatedAt: now,
    ...(input.ttlMs !== undefined
      ? { expiresAt: new Date(Date.now() + input.ttlMs).toISOString() }
      : {}),
  };
  // Persist after workspace create so a crash later still leaves a record.
  store.add(session);

  // herdr caps agent-start readiness at 300000ms and rejects larger values
  // with invalid_agent_timeout. Clamp here; prompt/wait keep the caller's
  // timeout, which has no such cap in herdr.
  const startTimeoutMs = Math.min(Math.max(input.timeoutMs ?? 60000, 1000), 300000);
  const startArgs = [
    'agent',
    'start',
    name,
    '--kind',
    kindDef.herdrKind,
    '--pane',
    paneId,
    '--timeout',
    String(startTimeoutMs),
  ];
  if (input.agentArgs && input.agentArgs.length) startArgs.push('--', ...input.agentArgs);
  const warnings = input.kind === 'claude' ? claudeTrustWarnings(cwd) : [];
  try {
    await runHerdr(startArgs, startTimeoutMs + 10000);
  } catch (err) {
    if (err instanceof HerdrError && err.code === 'agent_not_ready') {
      return {
        session,
        created: true,
        blocked: true,
        error: { code: err.code, message: err.message },
        ...(warnings.length ? { warnings } : {}),
      };
    }
    throw err;
  }
  store.touch(session);
  if (input.focus) await focusSession(session).catch(() => {});

  let promptResult: unknown;
  if (input.task) {
    promptResult = await promptSession(store, session, {
      text: input.task,
      mode,
      wait: input.wait,
      timeoutMs: input.timeoutMs,
    });
  }
  return { session, created: true, promptResult, ...(warnings.length ? { warnings } : {}) };
}

/** Remove expired sessions; a failed close still drops the record. */
export async function reapExpiredSessions(
  store: SessionStore,
  now: Date = new Date(),
): Promise<{ reaped: string[]; failed: string[] }> {
  const reaped: string[] = [];
  const failed: string[] = [];
  for (const session of [...store.sessions]) {
    if (!session.expiresAt) continue;
    const expires = Date.parse(session.expiresAt);
    if (!Number.isFinite(expires) || expires > now.getTime()) continue;
    try {
      await closeSession(store, session);
      reaped.push(session.id);
    } catch {
      store.remove(session.id);
      failed.push(session.id);
    }
  }
  return { reaped, failed };
}

export interface PromptInput {
  text: string;
  mode?: string;
  wait?: boolean;
  timeoutMs?: number;
}

export async function promptSession(
  store: SessionStore,
  session: Session,
  input: PromptInput,
): Promise<unknown> {
  if (typeof input.text !== 'string' || !input.text) {
    throw new HttpError(400, 'validation_error', 'text is required');
  }
  const text = buildPromptText(input.text, input.mode ?? session.mode);
  const args = ['agent', 'prompt', session.name, text];
  let timeout = 60000;
  if (input.wait) {
    timeout = input.timeoutMs ?? 120000;
    args.push('--wait', '--timeout', String(timeout));
  }
  const result = await runHerdr(args, timeout + 10000);
  store.touch(session);
  return result;
}

export function extractText(result: unknown): string {
  if (typeof result === 'string') return result;
  const record = asRecord(result);
  if (record) {
    for (const k of ['text', 'output', 'content']) {
      if (typeof record[k] === 'string') return record[k] as string;
    }
    if (Array.isArray(record.lines)) return (record.lines as unknown[]).map(String).join('\n');
  }
  return JSON.stringify(result ?? '');
}

export async function readOutput(session: Session, lines: number): Promise<string> {
  const result = await runHerdr(
    ['agent', 'read', session.name, '--source', 'recent-unwrapped', '--lines', String(lines)],
    30000,
  );
  return extractText(result);
}

export async function waitSession(
  session: Session,
  input: { timeoutMs?: number; states?: string[] },
): Promise<unknown> {
  const timeout = input.timeoutMs ?? 60000;
  const args = ['agent', 'wait', session.name];
  if (input.states && input.states.length) args.push('--until', ...input.states);
  args.push('--timeout', String(timeout));
  return runHerdr(args, timeout + 10000);
}

export async function sendKeys(session: Session, keys: string[]): Promise<unknown> {
  if (!Array.isArray(keys) || keys.length === 0 || keys.some((k) => typeof k !== 'string' || !k)) {
    throw new HttpError(400, 'validation_error', 'keys must be a non-empty array of strings');
  }
  return runHerdr(['agent', 'send-keys', session.name, ...keys], 30000);
}

/** Bring the session workspace and agent pane to the front in attached
 * classic herdr TUI clients. Presentation only; the session runs either way. */
export async function focusSession(
  session: Session,
): Promise<{ focused: true; id: string; workspaceId: string; paneId: string; name: string }> {
  await runHerdr(['workspace', 'focus', session.workspaceId], 30000);
  await runHerdr(['agent', 'focus', session.name], 30000);
  return { focused: true, id: session.id, workspaceId: session.workspaceId, paneId: session.paneId, name: session.name };
}

export async function closeSession(store: SessionStore, session: Session): Promise<void> {
  await runHerdr(['workspace', 'close', session.workspaceId], 30000);
  store.remove(session.id);
}

/** Best-effort live agent info; never fails the request. */
export async function liveInfo(session: Session): Promise<{ state: string; agent?: unknown }> {
  try {
    const agent = await runHerdr(['agent', 'get', session.name], 10000);
    const record = asRecord(agent);
    const state =
      pick(record, ['state', 'status']) ??
      pick(asRecord(record?.agent), ['state', 'status']) ??
      'unknown';
    return { state, agent };
  } catch {
    return { state: 'unknown' };
  }
}

export async function herdrStatus(): Promise<{ server: string; status: string; version: string }> {
  const status = (await runHerdrText(['status'], 10000)).trim();
  let version = '';
  try {
    version = (await runHerdrText(['--version'], 10000)).trim();
  } catch {
    // status already proved the binary answers.
  }
  return { server: 'ok', status, version };
}

export function requireSession(store: SessionStore, id: string): Session {
  const session = store.get(id);
  if (!session) throw new HttpError(404, 'session_not_found', `no such session: ${id}`);
  return session;
}
