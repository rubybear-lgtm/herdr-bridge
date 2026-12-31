// Domain model: KINDS registry, session record + JSON-file store, and the
// start/prompt/close workflow built on the herdr adapter.
// Model the Domain: one registry entry adds a kind; one record shape carries
// a session end to end. Boundary Discipline: validation lives here at the
// HTTP/MCP edge; internal callers trust these types.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { HerdrError, runBinaryText, runHerdr, runHerdrText, spawnHerdrServer } from './herdr.ts';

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
  worktree?: { branch: string; path: string; repoRoot: string };
}

export type Intent = 'fast' | 'balanced' | 'deep';

export interface StartSessionInput {
  kind: string;
  cwd: string;
  task?: string;
  label?: string;
  mode?: Mode;
  idempotencyKey?: string;
  wait?: boolean;
  timeoutMs?: number;
  waitFor?: string;
  ttlMs?: number;
  agentArgs?: string[];
  focus?: boolean;
  model?: string;
  intent?: Intent;
  worktree?: boolean;
}

/** Session cap from HERDR_BRIDGE_MAX_SESSIONS: an integer > 0, else unbounded. */
export function maxSessions(): number {
  const raw = process.env.HERDR_BRIDGE_MAX_SESSIONS;
  if (raw === undefined) return Infinity;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : Infinity;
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

export function ompBin(): string {
  return process.env.HERDR_BRIDGE_OMP_BIN || 'omp';
}

// Clients send intent or a fuzzy model name; exact pins are brittle as
// catalogs churn. Resolution happens here, on the bridge box at launch,
// so the durable contract is the owner's alias file, not a model ID
// stored in a remote client's prompt or config.
export function modelAliasesPath(): string {
  return (
    process.env.HERDR_BRIDGE_MODEL_ALIASES_FILE ||
    path.join(path.dirname(stateFilePath()), 'model-aliases.json')
  );
}

interface ModelAliases {
  aliases: Record<string, string>;
  intents: Record<string, string>;
}

function stringMap(v: unknown): Record<string, string> {
  const rec = asRecord(v);
  if (!rec) return {};
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(rec)) {
    if (typeof val === 'string') out[k] = val;
  }
  return out;
}

/** Read the alias file fresh on every start; missing/corrupt means empty. */
function loadModelAliases(): ModelAliases {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(modelAliasesPath(), 'utf8'));
    const rec = asRecord(parsed);
    return { aliases: stringMap(rec?.aliases), intents: stringMap(rec?.intents) };
  } catch {
    return { aliases: {}, intents: {} };
  }
}

export function resolveModel(input: {
  model?: string;
  intent?: string;
}): { resolved?: string; warnings: string[] } {
  const warnings: string[] = [];
  const { aliases, intents } = loadModelAliases();
  if (input.model) {
    // One level only: an alias target is never re-expanded.
    return { resolved: aliases[input.model] ?? input.model, warnings };
  }
  if (input.intent) {
    const raw = intents[input.intent];
    if (raw === undefined) {
      warnings.push(`intent_undefined:${input.intent}`);
      return { warnings };
    }
    return { resolved: aliases[raw] ?? raw, warnings };
  }
  return { warnings };
}

function agentArgsHasModel(agentArgs: string[] | undefined): boolean {
  return !!agentArgs?.some((a) => a === '--model' || a.startsWith('--model='));
}

function agentArgsModelValue(agentArgs: string[] | undefined): string | undefined {
  if (!agentArgs) return undefined;
  for (let i = 0; i < agentArgs.length; i++) {
    const a = agentArgs[i];
    if (a === '--model') return agentArgs[i + 1];
    if (a.startsWith('--model=')) return a.slice('--model='.length);
  }
  return undefined;
}

// OMP-only model policy: OMP sessions may use Chinese models (DeepSeek,
// Qwen, GLM, Kimi, MiniMax) or Muse (Meta muse-ember via opencode-go)
// only. Anthropic, OpenAI, and Gemini families are banned on OMP. Claude-kind
// sessions are exempt (that kind is Anthropic by definition). A session with
// no resolved model uses omp's own config and is not policed here; owners
// should align omp modelRoles with this policy separately.
const BANNED_MODEL_RE = /claude|opus|sonnet|haiku|gpt-|openai|gemini|anthropic|codex/;
const BANNED_PROVIDERS: Record<string, true> = {
  anthropic: true,
  openai: true,
  'openai-codex': true,
  google: true,
  'google-antigravity': true,
  'antigravity-cli': true,
};

function isBannedModelText(text: string): boolean {
  const lower = text.toLowerCase();
  if (BANNED_MODEL_RE.test(lower)) return true;
  const provider = lower.split('/')[0]?.trim();
  return !!provider && BANNED_PROVIDERS[provider] === true;
}

function isBannedModel(raw: unknown): boolean {
  const rec = asRecord(raw);
  if (!rec) return isBannedModelText(String(raw ?? ''));
  const provider = typeof rec.provider === 'string' ? rec.provider : '';
  if (provider && BANNED_PROVIDERS[provider.toLowerCase()] === true) return true;
  const text = [rec.provider, rec.id, rec.selector]
    .map((v) => (typeof v === 'string' ? v : v == null ? '' : String(v)))
    .join(' ');
  return BANNED_MODEL_RE.test(text.toLowerCase());
}

function modelPolicyError(resolved: string): HttpError {
  return new HttpError(
    400,
    'model_policy_blocked',
    `OMP model policy blocked "${resolved}": Anthropic, OpenAI, and Gemini models are not allowed on OMP; allowed models are Chinese providers (DeepSeek, Qwen, GLM, Kimi, MiniMax) and Muse`,
  );
}

/**
 * omp-only preflight. Warns (never blocks) when the resolved model is
 * unknown or the check itself fails; throws model_policy_blocked when the
 * resolved string or every catalog hit is a banned family.
 */
async function modelPreflightWarnings(resolved: string): Promise<string[]> {
  if (isBannedModelText(resolved)) throw modelPolicyError(resolved);
  const query = resolved.split('/').pop() || resolved;
  let hits: unknown[];
  try {
    const text = await runBinaryText(ompBin(), ['models', 'find', query, '--json'], 30000);
    const parsed: unknown = JSON.parse(text);
    const models = asRecord(parsed)?.models;
    if (!Array.isArray(models)) return ['model_check_failed'];
    hits = models;
  } catch {
    return ['model_check_failed'];
  }
  if (hits.length === 0) return [`model_not_found:${resolved}`];
  const bannedCount = hits.filter(isBannedModel).length;
  if (bannedCount === hits.length) throw modelPolicyError(resolved);
  return bannedCount > 0 ? [`model_policy_matches_banned:${bannedCount}`] : [];
}

export interface ModelInfo {
  provider: unknown;
  id: unknown;
  selector: unknown;
  name: unknown;
  contextWindow: unknown;
  maxTokens: unknown;
  thinking: unknown;
  allowed: boolean;
}

export interface ListModelsResult {
  kind: string;
  models: ModelInfo[];
  note?: string;
  excludedByPolicy?: number;
}

const MODELS_CACHE_TTL_MS = 300000;
let modelsCache: { at: number; raw: unknown[] } | null = null;

export function clearModelsCache(): void {
  modelsCache = null;
}

function normalizeModel(raw: unknown): ModelInfo {
  const rec = asRecord(raw) ?? {};
  return {
    provider: rec.provider ?? null,
    id: rec.id ?? null,
    selector: rec.selector ?? null,
    name: rec.name ?? null,
    contextWindow: rec.contextWindow ?? null,
    maxTokens: rec.maxTokens ?? null,
    thinking: rec.thinking ?? null,
    allowed: !isBannedModel(raw),
  };
}

export async function listModels(kind: string, query?: string): Promise<ListModelsResult> {
  if (kind !== 'omp') {
    return {
      kind,
      models: [],
      note: 'model discovery is only available for omp; for claude pass --model through agentArgs/model and rely on claude aliases',
    };
  }
  let raw: unknown[];
  if (modelsCache && Date.now() - modelsCache.at < MODELS_CACHE_TTL_MS) {
    raw = modelsCache.raw;
  } else {
    let text: string;
    try {
      text = await runBinaryText(ompBin(), ['models', 'ls', '--json'], 60000);
    } catch (err) {
      throw new HttpError(
        502,
        'models_unavailable',
        err instanceof Error ? err.message : String(err),
      );
    }
    let models: unknown;
    try {
      models = asRecord(JSON.parse(text) as unknown)?.models;
    } catch {
      models = undefined;
    }
    if (!Array.isArray(models)) {
      throw new HttpError(502, 'models_unavailable', 'omp models ls returned unparseable output');
    }
    raw = models;
    modelsCache = { at: Date.now(), raw };
  }
  const q = query?.trim().toLowerCase();
  const filtered = raw
    .map(normalizeModel)
    .filter((m) => {
      if (!q) return true;
      const haystack = [m.provider, m.id, m.selector, m.name]
        .map((v) => (typeof v === 'string' ? v : v == null ? '' : String(v)))
        .join(' ')
        .toLowerCase();
      return haystack.includes(q);
    });
  // Policy exclusion counts within the query-filtered set.
  const excludedByPolicy = filtered.filter((m) => !m.allowed).length;
  const models = filtered.filter((m) => m.allowed);
  return { kind, models, excludedByPolicy };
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

/** Taken names are store names plus live herdr agents. The live list is
 * best effort: a failure means store-only, never a failed create. */
async function takenAgentNames(store: SessionStore): Promise<Set<string>> {
  const taken = new Set(store.sessions.map((s) => s.name));
  try {
    const result = await runHerdr(['agent', 'list'], 10000);
    const agents = asRecord(result)?.agents;
    if (Array.isArray(agents)) {
      for (const entry of agents) {
        const n = asRecord(entry)?.name;
        if (typeof n === 'string' && n) taken.add(n);
      }
    }
  } catch {
    // Live list failed; store names still guard collisions within the bridge.
  }
  return taken;
}

/** First free name: base, then base-2, base-3, ... The suffix replaces the
 * tail so the total stays <=32 chars and still matches NAME_RE. */
function uniqueAgentName(base: string, taken: Set<string>): string {
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) {
    const suffix = `-${n}`;
    const head = base.slice(0, 32 - suffix.length).replace(/[-_]+$/, '');
    const candidate = `${head}${suffix}`;
    if (NAME_RE.test(candidate) && !taken.has(candidate)) return candidate;
  }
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
function parseWorkspaceCreate(result: unknown): {
  workspaceId: string;
  paneId: string;
  tabId?: string;
  worktree?: { checkoutPath?: string; repoRoot?: string };
} {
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
  const out: {
    workspaceId: string;
    paneId: string;
    tabId?: string;
    worktree?: { checkoutPath?: string; repoRoot?: string };
  } = {
    workspaceId: String(workspaceId),
    paneId: String(paneId),
  };
  if (tabId) out.tabId = String(tabId);
  const wt = asRecord(asRecord(root?.workspace)?.worktree);
  if (wt) {
    const checkoutPath = pick(wt, ['checkout_path', 'checkoutPath']);
    const repoRoot = pick(wt, ['repo_root', 'repoRoot']);
    if (checkoutPath || repoRoot) {
      out.worktree = {
        ...(checkoutPath ? { checkoutPath: String(checkoutPath) } : {}),
        ...(repoRoot ? { repoRoot: String(repoRoot) } : {}),
      };
    }
  }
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

/** waitFor is omp-only: herdr has no OMP detection manifest, so callers
 * wait on output content instead of herdr --wait. Fail fast at every entry. */
function validateWaitFor(kind: string, waitFor: string | undefined): void {
  if (waitFor === undefined) return;
  if (typeof waitFor !== 'string' || waitFor === '') {
    throw new HttpError(400, 'validation_error', 'waitFor must be a non-empty string');
  }
  if (kind !== 'omp') {
    throw new HttpError(400, 'validation_error', 'waitFor is only supported for omp sessions');
  }
}

function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

function countOccurrences(text: string, needle: string): number {
  if (!needle) return 0;
  return text.split(needle).length - 1;
}

/**
 * Omp-TUI working heuristic for the waitFor gate: while working, the pane
 * tail carries a `Working…` (thinking) or `Running <activity>` status line,
 * and the status border line (`╭── ...`) carries a spinner plus an elapsed
 * timer like `3s`. At completion the tail has neither. This matches the
 * current omp TUI only and may drift when the omp UI changes.
 */
function ompPaneLooksWorking(text: string): boolean {
  const lines = text.split('\n');
  const tail = lines.slice(-8);
  if (tail.some((line) => line.includes('Working…') || /^\s*Running\s/.test(line))) {
    return true;
  }
  const border = [...lines].reverse().find((line) => line.startsWith('╭'));
  return border !== undefined && /\s\d+s[\s·]/.test(border);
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
  validateWaitFor(input.kind, input.waitFor);
  if (input.ttlMs !== undefined && (!Number.isFinite(input.ttlMs) || input.ttlMs <= 0)) {
    throw new HttpError(400, 'validation_error', 'ttlMs must be a finite number > 0');
  }
  const cwd = validateCwd(input.cwd);
  const mode: Mode = input.mode === 'poteto' ? 'poteto' : 'plain';
  // Box-side model/intent resolution; read fresh so owner edits apply now.
  const { resolved, warnings: modelWarnings } = resolveModel(input);
  const agentArgsOverrideModel = agentArgsHasModel(input.agentArgs);

  // Make Operations Idempotent: a replayed key returns the existing session
  // without creating a second herdr workspace.
  if (input.idempotencyKey) {
    const existing = store.getByIdempotencyKey(input.idempotencyKey);
    if (existing) {
      if (input.focus) await focusSession(existing).catch(() => {});
      const replayBase = input.label ? sanitizeAgentName(input.label, input.kind) : undefined;
      const replayWarnings = [
        ...modelWarnings,
        ...(replayBase && existing.name !== replayBase
          ? [`agent_name_suffixed:${replayBase}->${existing.name}`]
          : []),
      ];
      return {
        session: existing,
        created: false,
        ...(replayWarnings.length ? { warnings: replayWarnings } : {}),
      };
    }
  }

  if (store.sessions.length >= maxSessions()) {
    throw new HttpError(
      429,
      'max_sessions_reached',
      `maximum sessions reached (${maxSessions()}); close a session before starting another`,
    );
  }

  // Fail fast on the OMP model policy, before any workspace is created.
  // The effective model is checked whatever its source: resolved
  // model/intent or an explicit agentArgs --model must not bypass policy.
  const effectiveModel = agentArgsModelValue(input.agentArgs) ?? resolved;
  if (input.kind === 'omp' && effectiveModel && isBannedModelText(effectiveModel)) {
    throw modelPolicyError(effectiveModel);
  }
  const preflightWarnings =
    input.kind === 'omp' && effectiveModel ? await modelPreflightWarnings(effectiveModel) : [];

  await ensureHerdrServer();

  const baseName = sanitizeAgentName(input.label, input.kind);
  const name = uniqueAgentName(baseName, await takenAgentNames(store));
  const nameWarnings = name !== baseName ? [`agent_name_suffixed:${baseName}->${name}`] : [];
  const label = input.label || name;
  let workspaceId: string;
  let paneId: string;
  let tabId: string | undefined;
  let worktreeInfo: Session['worktree'];
  let sessionCwd = cwd;
  if (input.worktree) {
    let repoRoot = '';
    try {
      repoRoot = (
        await runBinaryText('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], 30000)
      ).trim();
    } catch {
      repoRoot = '';
    }
    if (!repoRoot) {
      throw new HttpError(400, 'worktree_not_git', `cwd ${cwd} is not inside a git repository`);
    }
    const branch = `herdr/${name}`;
    const wtPath = `${repoRoot}-herdr-${name}`;
    const created = await runHerdr(
      [
        'worktree',
        'create',
        '--cwd',
        cwd,
        '--branch',
        branch,
        '--path',
        wtPath,
        '--label',
        label,
        input.focus ? '--focus' : '--no-focus',
      ],
      60000,
    );
    const parsed = parseWorkspaceCreate(created);
    workspaceId = parsed.workspaceId;
    paneId = parsed.paneId;
    tabId = parsed.tabId;
    worktreeInfo = {
      branch,
      path: parsed.worktree?.checkoutPath ?? wtPath,
      repoRoot: parsed.worktree?.repoRoot ?? repoRoot,
    };
    sessionCwd = worktreeInfo.path;
  } else {
    const created = await runHerdr(
      ['workspace', 'create', '--cwd', cwd, '--label', label, input.focus ? '--focus' : '--no-focus'],
      30000,
    );
    const parsed = parseWorkspaceCreate(created);
    workspaceId = parsed.workspaceId;
    paneId = parsed.paneId;
    tabId = parsed.tabId;
  }
  const now = new Date().toISOString();
  const session: Session = {
    id: `sess-${randomUUID().slice(0, 8)}`,
    name,
    kind: input.kind,
    mode,
    cwd: sessionCwd,
    label,
    workspaceId,
    paneId,
    ...(tabId ? { tabId } : {}),
    ...(worktreeInfo ? { worktree: worktreeInfo } : {}),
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
  // Explicit agentArgs --model wins; otherwise resolved model goes first.
  const effectiveAgentArgs = [
    ...(resolved && !agentArgsOverrideModel ? ['--model', resolved] : []),
    ...(input.agentArgs ?? []),
  ];
  if (effectiveAgentArgs.length) startArgs.push('--', ...effectiveAgentArgs);
  const warnings = [
    ...nameWarnings,
    ...modelWarnings,
    ...preflightWarnings,
    ...(input.kind === 'claude' ? claudeTrustWarnings(cwd) : []),
  ];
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
      waitFor: input.waitFor,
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
      evictSessionCursors(session.id);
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
  queue?: boolean;
  waitFor?: string;
}

export async function promptSession(
  store: SessionStore,
  session: Session,
  input: PromptInput,
): Promise<unknown> {
  if (typeof input.text !== 'string' || !input.text) {
    throw new HttpError(400, 'validation_error', 'text is required');
  }
  validateWaitFor(session.kind, input.waitFor);
  // Snapshot check, not a lock: live state can change between this check
  // and the prompt below. Only an explicit "working" blocks; "unknown"
  // (liveInfo failure fallback) proceeds and herdr still rejects truly
  // blocked agents itself. herdr --wait turn attribution limits remain.
  const { state } = await liveInfo(session);
  if (state === 'working' && !input.queue) {
    throw new HttpError(
      409,
      'agent_busy',
      `agent ${session.name} is working; retry when idle or send with queue:true`,
    );
  }
  const text = buildPromptText(input.text, input.mode ?? session.mode);
  // OMP waitFor: herdr has no OMP detection manifest, so herdr --wait's
  // working-observation gate can stall on a prompt that was submitted and
  // ran. Submit without --wait and poll output for a caller-supplied
  // result-only string. waitFor implies waiting; input.wait is ignored.
  // The string must not appear in the prompt text itself, or pane echo of
  // the prompt can satisfy the settled match before any work happens.
  //
  // Matched means present in settled output: the increased occurrence
  // count must survive five consecutive identical reads, >=4s of
  // unchanged pane while the marker is present (1s poll interval), and
  // the accepting read must show no omp working indicators (see
  // ompPaneLooksWorking). Stability does not accumulate while the pane
  // looks working, so a silent generation pause with `Working…` on
  // screen does not count. Streaming or plan/thinking echoes that
  // restate the string while the pane keeps changing do not count, and
  // neither do sub-4s generation pauses. The working-indicator
  // heuristic is omp-TUI-specific and may drift with omp UI changes. A
  // tool wait silent for more than 4s with no working indicators can
  // still settle early, so callers must still verify the output before
  // treating the prompt as done.
  if (input.waitFor !== undefined) {
    let baseline = '';
    try {
      baseline = await readOutput(session, 200);
    } catch {
      baseline = '';
    }
    const baselineCount = countOccurrences(baseline, input.waitFor);
    const promptResult = await runHerdr(['agent', 'prompt', session.name, text], 60000 + 10000);
    store.touch(session);
    const deadline = Date.now() + (input.timeoutMs ?? 120000);
    // Identical repeats required after the first sighting read: five
    // consecutive identical reads span >=4s at the 1s poll interval.
    const STABLE_POLLS_REQUIRED = 4;
    let matched = false;
    let prevText = baseline;
    let lastText = baseline;
    let stablePolls = 0;
    while (!matched && Date.now() < deadline) {
      await sleep(Math.min(1000, Math.max(0, deadline - Date.now())));
      let curText: string;
      try {
        curText = await readOutput(session, 200);
      } catch {
        // Keep polling until the deadline; submission already succeeded.
        // An error read proves nothing: prevText and stablePolls stay
        // untouched, so stability never advances on a failed read.
        continue;
      }
      lastText = curText;
      const matchedNow = countOccurrences(curText, input.waitFor) > baselineCount;
      const looksWorking = ompPaneLooksWorking(curText);
      if (!looksWorking && matchedNow && curText === prevText) {
        stablePolls++;
      } else {
        // Visible work resets stability: no accumulating while working.
        stablePolls = 0;
      }
      prevText = curText;
      matched = matchedNow && stablePolls >= STABLE_POLLS_REQUIRED && !looksWorking;
    }
    const unstableMatch =
      !matched && countOccurrences(lastText, input.waitFor) > baselineCount;
    const waitForInfo = { match: input.waitFor, matched, timedOut: !matched, unstableMatch };
    const record = asRecord(promptResult);
    return record ? { ...record, waitFor: waitForInfo } : { result: promptResult, waitFor: waitForInfo };
  }
  const args = ['agent', 'prompt', session.name, text];
  let timeout = 60000;
  if (input.wait) {
    timeout = input.timeoutMs ?? 120000;
    args.push('--wait', '--timeout', String(timeout));
  }
  let result: unknown;
  try {
    result = await runHerdr(args, timeout + 10000);
  } catch (err) {
    // OMP-only: herdr's idle fallback can report agent_prompt_stalled for a
    // prompt that was submitted and ran. Convert to a submitted result;
    // callers verify via read output before resubmitting. Non-omp kinds keep
    // the existing herdr error mapping.
    if (session.kind === 'omp' && err instanceof HerdrError && err.code === 'agent_prompt_stalled') {
      store.touch(session);
      return {
        stalled: true,
        submitted: true,
        code: 'agent_prompt_stalled',
        note: 'prompt was submitted but herdr observed no working state within 5s (known OMP detection fallback); verify via herdr_read_output before resubmitting',
      };
    }
    throw err;
  }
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

// Incremental output cursors: each cursor id maps to the last full snapshot
// seen for its session. A known cursor returns only the delta since that
// snapshot; an unknown or mismatched cursor resets with a full snapshot.
// Snapshots live in memory only and die with the process or the session.
const cursorStore = new Map<string, { sessionId: string; text: string }>();

export function evictSessionCursors(sessionId: string): void {
  for (const [cursor, entry] of cursorStore) {
    if (entry.sessionId === sessionId) cursorStore.delete(cursor);
  }
}

function newCursorId(): string {
  return `cur_${randomBytes(6).toString('hex')}`;
}

// Line-based diff, not string append: TUI snapshots are not append-only.
// New lines insert in the middle while status/border boilerplate repeats
// at the tail (and old head lines scroll off), so a tail-anchor search can
// match at the very end and slice the delta to empty. The delta is the
// new snapshot's middle lines between the longest common line prefix and
// suffix; repeated head/tail lines are excluded.
function computeDelta(prev: string, cur: string): { text: string; reset: boolean } {
  const p = prev.split('\n');
  const c = cur.split('\n');
  let pre = 0;
  while (pre < p.length && pre < c.length && p[pre] === c[pre]) pre++;
  let suf = 0;
  const maxSuf = Math.min(p.length - pre, c.length - pre);
  while (suf < maxSuf && p[p.length - 1 - suf] === c[c.length - 1 - suf]) suf++;
  const deltaLines = c.slice(pre, c.length - suf);
  if (pre === 0 && suf === 0 && deltaLines.length === c.length) {
    return { text: cur, reset: true };
  }
  return { text: deltaLines.join('\n'), reset: false };
}

export async function readOutputWithCursor(
  session: Session,
  lines: number,
  cursor?: string,
): Promise<{ text: string; cursor: string; reset: boolean }> {
  const entry = cursor ? cursorStore.get(cursor) : undefined;
  if (!entry || entry.sessionId !== session.id) {
    const text = await readOutput(session, lines);
    const id = newCursorId();
    cursorStore.set(id, { sessionId: session.id, text });
    return { text, cursor: id, reset: true };
  }
  const cur = await readOutput(session, lines);
  const delta = computeDelta(entry.text, cur);
  entry.text = cur;
  return { text: delta.text, cursor: cursor as string, reset: delta.reset };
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

/**
 * Close a session. Worktree sessions go through `worktree remove`, which
 * deletes the checkout but keeps the branch; the bridge never deletes the
 * branch (it may hold agent commits). A dirty checkout fails removal with
 * dirty_worktree_requires_force, so fall back to closing the workspace and
 * keep the checkout plus branch on disk. Any other removal failure keeps
 * the record so the caller can retry.
 */
export async function closeSession(
  store: SessionStore,
  session: Session,
): Promise<{ worktreeRemoved?: boolean }> {
  let worktreeRemoved: boolean | undefined;
  if (session.worktree) {
    try {
      await runHerdr(['worktree', 'remove', '--workspace', session.workspaceId], 30000);
      worktreeRemoved = true;
    } catch (removeErr) {
      const code = removeErr instanceof HerdrError ? removeErr.code : undefined;
      if (code !== 'dirty_worktree_requires_force') throw removeErr;
      await runHerdr(['workspace', 'close', session.workspaceId], 30000);
      worktreeRemoved = false;
    }
  } else {
    await runHerdr(['workspace', 'close', session.workspaceId], 30000);
  }
  evictSessionCursors(session.id);
  store.remove(session.id);
  return worktreeRemoved !== undefined ? { worktreeRemoved } : {};
}

/** Drop tracked sessions whose herdr workspace no longer exists (for
 * example after a herdr server restart). Any failure is a no-op. */
export async function reconcileSessions(store: SessionStore): Promise<string[]> {
  let live: Set<string>;
  try {
    const result = await runHerdr(['workspace', 'list'], 10000);
    const workspaces = Array.isArray(result) ? result : asRecord(result)?.workspaces;
    if (!Array.isArray(workspaces)) return [];
    live = new Set();
    for (const entry of workspaces) {
      const id = pick(asRecord(entry), ['workspace_id', 'workspaceId']);
      if (id) live.add(String(id));
    }
  } catch {
    return [];
  }
  const dropped: string[] = [];
  for (const session of [...store.sessions]) {
    if (!live.has(session.workspaceId)) {
      evictSessionCursors(session.id);
      store.remove(session.id);
      dropped.push(session.id);
    }
  }
  return dropped;
}

/** Best-effort live agent info; never fails the request. */
export async function liveInfo(session: Session): Promise<{ state: string; agent?: unknown }> {
  try {
    const agent = await runHerdr(['agent', 'get', session.name], 10000);
    const record = asRecord(agent);
    // Real herdr shape: result.agent.agent_status. Older/fake shapes use
    // state/status at either level. Check agent_status first.
    const state =
      pick(asRecord(record?.agent), ['agent_status', 'state', 'status']) ??
      pick(record, ['agent_status', 'state', 'status']) ??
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
