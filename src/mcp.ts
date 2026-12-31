// Stateless MCP Streamable HTTP: hand-rolled JSON-RPC 2.0 over POST /mcp.
// Tools delegate to the same domain workflow as the REST API; no logic is
// duplicated here.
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
  requireSession,
  sendKeys,
  startSession,
  waitSession,
} from './sessions.ts';
import type { StartSessionInput } from './sessions.ts';
import { RESOURCE_MIME, SESSIONS_HTML, SESSIONS_URI, SESSION_HTML, SESSION_URI } from './ui.ts';

export const SERVER_INFO = { name: 'herdr-bridge', version: '0.2.0' };
export const PROTOCOL_VERSION = '2025-03-26';

const str = { type: 'string' };
const num = { type: 'number' };
const bool = { type: 'boolean' };

function schema(properties: Record<string, unknown>, required: string[]): unknown {
  return { type: 'object', properties, required, additionalProperties: false };
}

export const TOOLS = [
  {
    name: 'herdr_status',
    description: 'Check that the herdr CLI/server is reachable and report its status text.',
    inputSchema: schema({}, []),
  },
  {
    name: 'herdr_list_kinds',
    description: 'List agent kinds this bridge can start (claude, omp).',
    inputSchema: schema({}, []),
  },
  {
    name: 'herdr_start_session',
    description:
      'Start a coding-agent session in a herdr workspace. mode "poteto" pins poteto-mode via prompt preamble. idempotencyKey makes retries safe. focus=true brings the workspace and agent pane front in attached classic herdr TUI clients.',
    inputSchema: schema(
      {
        kind: str,
        cwd: str,
        task: str,
        label: str,
        mode: { type: 'string', enum: ['poteto', 'plain'] },
        idempotencyKey: str,
        wait: bool,
        timeoutMs: num,
        waitFor: str,
        ttlMs: num,
        focus: bool,
        agentArgs: { type: 'array', items: str },
        model: str,
        intent: { type: 'string', enum: ['fast', 'balanced', 'deep'] },
        worktree: bool,
      },
      ['kind', 'cwd'],
    ),
    _meta: { ui: { resourceUri: SESSION_URI } },
  },
  {
    name: 'herdr_list_models',
    description:
      'Discover models for a kind. omp queries the local omp catalog, excludes models banned by the OMP model policy (counted in excludedByPolicy), and annotates allowed; other kinds return an empty list with a note. Optional q filters by substring over provider, id, selector, and name.',
    inputSchema: schema({ kind: str, q: str }, []),
  },
  {
    name: 'herdr_list_sessions',
    description: 'List sessions this bridge created, with best-effort live state.',
    inputSchema: schema({}, []),
    _meta: { ui: { resourceUri: SESSIONS_URI } },
  },
  {
    name: 'herdr_get_session',
    description: 'Get one session by id, with best-effort live agent info.',
    inputSchema: schema({ id: str }, ['id']),
    _meta: { ui: { resourceUri: SESSION_URI } },
  },
  {
    name: 'herdr_prompt',
    description:
      'Send a prompt to a session agent. Refuses implicitly via herdr error when the agent is blocked. Rejects with agent_busy (409) when the agent is working, unless queue:true sends anyway; the busy check is a snapshot, not a lock. omp only: waitFor submits without herdr --wait and polls settled output until the string appears more often than before submit in five consecutive identical reads 1s apart (>=4s of unchanged pane while the marker is present) with no omp working indicators in the pane tail (Working…/Running status lines, or elapsed Ns timer in the status border; timeoutMs deadline, default 120000). Stability does not accumulate while the pane looks working; the heuristic is omp-TUI-specific and may drift with omp UI changes. The result gains waitFor {match, matched, timedOut, unstableMatch}, where unstableMatch:true on timeout means the string was present but output never settled (including still-working at the deadline). Still verify output before treating the prompt as done, because a tool wait silent for more than 4s with no working indicators can settle early. Choose a string that does not appear in the prompt text. An omp agent_prompt_stalled on a --wait prompt returns {stalled:true, submitted:true} instead of an error.',
    inputSchema: schema(
      { id: str, text: str, mode: { type: 'string', enum: ['poteto', 'plain'] }, wait: bool, timeoutMs: num, queue: bool, waitFor: str },
      ['id', 'text'],
    ),
    _meta: { ui: { resourceUri: SESSION_URI } },
  },
  {
    name: 'herdr_read_output',
    description:
      'Read recent terminal output for a session. Pass a cursor from a previous call to get only new output since then (reset:true means the reply is a full snapshot).',
    inputSchema: schema({ id: str, lines: num, cursor: str }, ['id']),
    _meta: { ui: { resourceUri: SESSION_URI } },
  },
  {
    name: 'herdr_wait',
    description: 'Wait until the session agent reaches a state (default: idle-ish herdr wait semantics).',
    inputSchema: schema({ id: str, timeoutMs: num, states: { type: 'array', items: str } }, ['id']),
  },
  {
    name: 'herdr_send_keys',
    description: 'Send raw keys (e.g. Escape, Enter) to a session agent.',
    inputSchema: schema({ id: str, keys: { type: 'array', items: str } }, ['id', 'keys']),
  },
  {
    name: 'herdr_focus_session',
    description: 'Bring the session workspace and agent pane front in attached classic herdr TUI clients.',
    inputSchema: schema({ id: str }, ['id']),
  },
  {
    name: 'herdr_close_session',
    description: 'Close the herdr workspace for a session this bridge created and drop its record.',
    inputSchema: schema({ id: str }, ['id']),
    _meta: { ui: { resourceUri: SESSIONS_URI } },
  },
];

function kindsList(): unknown {
  return { kinds: Object.values(KINDS).map((k) => ({ kind: k.kind, herdrKind: k.herdrKind, label: k.label })) };
}

async function callTool(store: SessionStore, name: string, args: Record<string, unknown>): Promise<unknown> {
  switch (name) {
    case 'herdr_status':
      return herdrStatus();
    case 'herdr_list_kinds':
      return kindsList();
    case 'herdr_start_session': {
      const { session, created, promptResult, blocked, error, warnings } = await startSession(
        store,
        args as unknown as StartSessionInput,
      );
      return {
        ...session,
        created,
        ...(blocked ? { blocked } : {}),
        ...(error ? { error } : {}),
        ...(warnings && warnings.length ? { warnings } : {}),
        ...(promptResult !== undefined ? { prompt: promptResult } : {}),
      };
    }
    case 'herdr_list_models':
      return listModels(
        typeof args.kind === 'string' ? args.kind : 'omp',
        typeof args.q === 'string' ? args.q : typeof args.query === 'string' ? args.query : undefined,
      );
    case 'herdr_list_sessions': {
      const sessions = [];
      for (const s of store.sessions) sessions.push({ ...s, liveState: (await liveInfo(s)).state });
      return { sessions };
    }
    case 'herdr_get_session': {
      const session = requireSession(store, String(args.id ?? ''));
      return { ...session, live: await liveInfo(session) };
    }
    case 'herdr_prompt': {
      const session = requireSession(store, String(args.id ?? ''));
      const result = await promptSession(store, session, {
        text: String(args.text ?? ''),
        mode: typeof args.mode === 'string' ? args.mode : undefined,
        wait: args.wait === true,
        timeoutMs: typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined,
        queue: args.queue === true,
        waitFor: typeof args.waitFor === 'string' ? args.waitFor : undefined,
      });
      return { id: session.id, result };
    }
    case 'herdr_read_output': {
      const session = requireSession(store, String(args.id ?? ''));
      const lines = typeof args.lines === 'number' ? args.lines : 120;
      const cursor = typeof args.cursor === 'string' && args.cursor ? args.cursor : undefined;
      const out = await readOutputWithCursor(session, lines, cursor);
      return { id: session.id, text: out.text, cursor: out.cursor, reset: out.reset };
    }
    case 'herdr_wait': {
      const session = requireSession(store, String(args.id ?? ''));
      const result = await waitSession(session, {
        timeoutMs: typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined,
        states: Array.isArray(args.states) ? (args.states as string[]) : undefined,
      });
      return { result };
    }
    case 'herdr_send_keys': {
      const session = requireSession(store, String(args.id ?? ''));
      const result = await sendKeys(session, args.keys as string[]);
      return { result };
    }
    case 'herdr_focus_session': {
      const session = requireSession(store, String(args.id ?? ''));
      return focusSession(session);
    }
    case 'herdr_close_session': {
      const session = requireSession(store, String(args.id ?? ''));
      const worktree = session.worktree;
      const info = await closeSession(store, session);
      return {
        closed: true,
        id: session.id,
        ...(worktree
          ? { worktree: { branch: worktree.branch, path: worktree.path, removed: info.worktreeRemoved ?? false } }
          : {}),
      };
    }
    default:
      throw new HttpError(400, 'unknown_tool', `unknown tool: ${name}`);
  }
}

function errorInfo(err: unknown): { code: string; message: string } {
  if (err instanceof HttpError) return { code: err.code, message: err.message };
  if (err && typeof err === 'object' && 'code' in err) {
    const e = err as { code?: unknown; message?: unknown };
    return { code: String(e.code ?? 'error'), message: String(e.message ?? err) };
  }
  return { code: 'error', message: String(err) };
}

/** Returns a JSON-RPC response object, or null for notifications (HTTP 202). */
export async function handleMcpMessage(store: SessionStore, msg: unknown): Promise<unknown> {
  if (!msg || typeof msg !== 'object') {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid request' } };
  }
  const { id, method, params } = msg as { id?: unknown; method?: unknown; params?: Record<string, unknown> };
  if (typeof method !== 'string' || method.startsWith('notifications/')) return null;
  const rpcId = id ?? null;
  try {
    switch (method) {
      case 'initialize':
        return {
          jsonrpc: '2.0',
          id: rpcId,
          result: {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: { tools: {}, resources: { listChanged: false } },
            serverInfo: SERVER_INFO,
          },
        };
      case 'ping':
        return { jsonrpc: '2.0', id: rpcId, result: {} };
      case 'resources/list':
        return {
          jsonrpc: '2.0',
          id: rpcId,
          result: {
            resources: [
              {
                uri: SESSIONS_URI,
                name: 'Herdr Bridge Sessions',
                description: 'Sessions dashboard card: list sessions, focus one, or close one.',
                mimeType: RESOURCE_MIME,
              },
              {
                uri: SESSION_URI,
                name: 'Herdr Bridge Session',
                description: 'Session card: fields, recent output, and a prompt box for one session.',
                mimeType: RESOURCE_MIME,
              },
            ],
          },
        };
      case 'resources/read': {
        const uri = String(params?.uri ?? '');
        const text = uri === SESSIONS_URI ? SESSIONS_HTML : uri === SESSION_URI ? SESSION_HTML : null;
        if (text === null) {
          return { jsonrpc: '2.0', id: rpcId, error: { code: -32002, message: `resource not found: ${uri}` } };
        }
        return { jsonrpc: '2.0', id: rpcId, result: { contents: [{ uri, mimeType: RESOURCE_MIME, text }] } };
      }
      case 'resources/templates/list':
        return { jsonrpc: '2.0', id: rpcId, result: { resourceTemplates: [] } };
      case 'tools/list':
        return { jsonrpc: '2.0', id: rpcId, result: { tools: TOOLS } };
      case 'tools/call': {
        const name = String(params?.name ?? '');
        const args = (params?.arguments ?? {}) as Record<string, unknown>;
        try {
          const result = await callTool(store, name, args);
          const structuredContent =
            result && typeof result === 'object' && !Array.isArray(result) ? result : undefined;
          return {
            jsonrpc: '2.0',
            id: rpcId,
            result: {
              content: [{ type: 'text', text: JSON.stringify(result) }],
              ...(structuredContent !== undefined ? { structuredContent } : {}),
            },
          };
        } catch (err) {
          const { code, message } = errorInfo(err);
          return {
            jsonrpc: '2.0',
            id: rpcId,
            result: {
              content: [{ type: 'text', text: JSON.stringify({ error: { code, message } }) }],
              isError: true,
            },
          };
        }
      }
      default:
        return { jsonrpc: '2.0', id: rpcId, error: { code: -32601, message: `method not found: ${method}` } };
    }
  } catch (err) {
    const { message } = errorInfo(err);
    return { jsonrpc: '2.0', id: rpcId, error: { code: -32603, message } };
  }
}
