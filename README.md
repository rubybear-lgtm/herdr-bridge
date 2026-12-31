# herdr-bridge

Delegate coding work to a local Claude Code / OMP session instead of burning a remote agent's usage.

herdr-bridge exposes the local [Herdr](https://herdr.dev) CLI as an authenticated HTTP REST API and an MCP Streamable HTTP endpoint, bound to loopback and published tailnet-only with Tailscale Serve. A remote agent (Grok Bot, Claude Code on another machine, OMP) starts a session on this box, prompts it, waits, reads output, and closes it. The token spend lands on this machine's Claude/OMP subscription sessions, not the caller's.

## Architecture

```
remote agent (client MCP config)
  |  HTTPS :8445 (tailnet only, bearer token)
  v
Tailscale Serve --https=8445--> http://127.0.0.1:7717
                                  |
                            herdr-bridge (node src/server.ts)
                            REST /v1/*  +  MCP POST /mcp
                                  |  execFile (no shell)
                                  v
                            herdr CLI --> herdr server --> panes
                                  |                     (claude / omp agents)
                            sessions.json (atomic writes, idempotent create)
```

Local clients can skip the network entirely: the `bin/herdr-bridge-mcp` stdio shim forwards newline JSON-RPC to the same `/mcp` endpoint. The plugin ships both entries (see `mcp.json`).

## Quickstart

Requirements: Node >= 22, `herdr` on PATH, TypeScript-free (Node type stripping runs `src/server.ts` directly). Zero npm dependencies.

```bash
node src/server.ts     # listens on 127.0.0.1:7717
```

Auth is local and fail-closed. On first start the server generates a bearer token at `~/.local/state/herdr-bridge/token` (mode 0600, directory 0700; override with `HERDR_BRIDGE_TOKEN_FILE`) and reuses it on later boots. It prints only the token file path to stderr, never the token value. You can instead set `HERDR_BRIDGE_TOKEN` explicitly. Local clients need no configuration: the stdio shim reads that same token file. Remote clients get the token when the owner copies it into their MCP client env once, out of band.

For remote clients, issue a per-client token locally instead of sharing the local token: `node scripts/tokens.mjs add <label>` prints the token once and stores only its sha256 hash. `node scripts/tokens.mjs list` and `revoke <idOrLabel>` manage them. Revocation applies without a restart (the server reloads `tokens.json` when its mtime changes). There is no HTTP API for token management, so a stolen token cannot mint new ones.

Publish to your tailnet (never the public internet):

```bash
./scripts/tailscale-serve.sh
```

That runs `tailscale serve --bg --https=8445 http://127.0.0.1:7717`. Reach the bridge at `https://<this-machine>.<tailnet>.ts.net:8445`.

Point an MCP client at it. For a local stdio client, use the shipped `mcp.json` `herdr-bridge` entry and set `HERDR_BRIDGE_TOKEN` in your own copy of the config. For a remote client, use the `herdr-bridge-remote` streamable-http entry, edit the host to your machine, and add the bearer token in your client's own header config. No token is ever committed to this repo.

Tests (fake herdr, no network, no real herdr server):

```bash
npm test
```

## Install as a plugin

This repo root is an Agent Plugins 1.0.0 plugin (`plugin.json`, `mcp.json`), and also a Claude Code plugin (`.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json`, `.mcp.json`).

Claude Code:

```bash
claude plugin validate .
claude plugin marketplace add /home/ruby/Documents/dev/herdr-bridge
claude plugin install herdr-bridge@herdr-bridge
```

OMP: load the plugin from this directory with your usual OMP plugin mechanism. The Agent Plugins `extensions` block in `plugin.json` carries a minimal OMP note; the stdio shim in `mcp.json` is the portable entry.

The bundled skill `skills/delegate-to-herdr/SKILL.md` teaches an agent when to delegate, how to run the workflow, and the safety rules. Its `references/api.md` is the full endpoint and tool reference.

## REST API

Auth: `Authorization: Bearer <HERDR_BRIDGE_TOKEN>` on everything except `GET /healthz`. Errors are `{error: {code, message}}`.

| Method | Path | Description |
| --- | --- | --- |
| GET | `/healthz` | `{ok, herdr}` probe, no auth |
| GET | `/v1/status` | herdr status/version text |
| GET | `/v1/kinds` | agent kinds registry (`claude`, `omp`) |
| GET | `/v1/models?kind=omp&q=flash` | model discovery (omp catalog; `q` substring filter; other kinds return empty + note) |
| POST | `/v1/sessions` | create workspace + agent, optional task prompt; 201, 200 on idempotent replay, or 202 when the agent start is blocked (`blocked: true`, session record included) |
| GET | `/v1/sessions` | tracked sessions with best-effort live state |
| GET | `/v1/sessions/:id` | one session + live agent info |
| POST | `/v1/sessions/:id/prompt` | prompt the agent (`mode: "poteto"` pins poteto-mode). A working agent is rejected with 409 `agent_busy` unless `queue: true` is sent; the check is a snapshot of live state, not a lock. OMP only: `waitFor` (string) polls output for a result string instead of herdr `--wait` (see below) |
| GET | `/v1/sessions/:id/output?lines=N&cursor=C` | recent terminal output as `{text, cursor, reset}`; pass `cursor` back for an incremental delta (see below) |
| POST | `/v1/sessions/:id/wait` | wait for agent states |
| POST | `/v1/sessions/:id/keys` | send raw keys |
| POST | `/v1/sessions/:id/focus` | bring workspace and agent pane front in attached classic herdr TUI clients |
| DELETE | `/v1/sessions/:id` | close the herdr workspace, drop the record (204) |

OMP `waitFor` prompts: herdr has no OMP detection manifest (`herdr agent explain` shows `default_known_agent_idle_fallback`), so herdr `--wait` can stall on a prompt that was submitted and ran. On `kind: "omp"` sessions only, send `waitFor: "<string>"` (on prompt, or on create with a task) to submit without `--wait` and poll output once a second, up to `timeoutMs` (default 120000), until the string occurs more often than it did before submit in settled output. Settled means five consecutive identical reads, 1s apart (>=4s of unchanged pane while the marker is present), all show the increased count, and the accepting read shows no omp working indicators in the pane tail (`Working…` or `Running ...` status lines, or an elapsed `Ns` timer in the `╭──` status border). Stability does not accumulate while the pane looks working, so a string restated in a plan or during a silent generation pause with `Working…` on screen does not match; neither does one restated while the pane keeps changing. The working-indicator heuristic is omp-TUI-specific and may drift with omp UI changes. The prompt result gains `waitFor: {match, matched, timedOut, unstableMatch}`; a timeout still returns 200 because submission succeeded, with `unstableMatch: true` when the string was present at the deadline but output never settled, and `unstableMatch: false` when it was absent (matched results also carry `unstableMatch: false`). Still verify the output before treating the prompt as done, because a tool wait silent for more than 4s with no working indicators can settle early. Choose a string that does not appear in the prompt text itself (a hash, a generated token, file contents); echo of the prompt in the pane can otherwise satisfy the match before the agent does any work. `waitFor` on a non-omp session, or an empty `waitFor`, is 400 `validation_error` (on create, before any workspace is created). An omp `--wait` prompt that herdr reports as `agent_prompt_stalled` returns 200 with `{stalled: true, submitted: true, code: "agent_prompt_stalled", note}`; read the output before resubmitting. Non-omp stalls keep the herdr error.

Incremental output cursor: `GET /v1/sessions/:id/output` (and MCP `herdr_read_output`) always returns `{text, cursor, reset}` (additive; existing `{text}` readers keep working). The first read, an unknown cursor, or a cursor minted for another session returns a full snapshot with `reset: true` and a fresh `cursor`. Pass that cursor back as `?cursor=` (REST) or `cursor` (MCP) to get only the new or changed middle lines since the snapshot that cursor last saw, with `reset: false` when the delta was computed. The delta is line-diff based: lines shared with the previous snapshot at the head or tail (repeated status/border boilerplate) are excluded, since TUI panes insert new lines in the middle rather than only appending. When the new snapshot shares no lines with the previous one, the reply is a full snapshot with `reset: true` under the same cursor; treat any `reset: true` delta as a full snapshot. An empty `text` with `reset: false` means no new output. Cursors are in-memory only: they die on bridge restart and when the session closes, after which the next read resets. Keep `lines` stable across polls of one cursor; changing it can force a reset, which is safe but returns the full snapshot again.

Worktree sessions: pass `worktree: true` on create to run the agent in its own linked git worktree of the `cwd` repository, so parallel sessions on the same repo do not share a checkout. The bridge resolves the repo root with `git rev-parse --show-toplevel` (400 `worktree_not_git` when `cwd` is not in a git repo), then creates branch `herdr/<name>` at path `<repoRoot>-herdr-<name>` via `herdr worktree create`. The session record gains `worktree: {branch, path, repoRoot}` and `cwd` becomes the checkout path. Closing a worktree session runs `herdr worktree remove`: on a clean checkout that deletes the checkout directory and keeps the branch. On a dirty checkout herdr refuses removal, so the bridge falls back to closing the workspace only; the checkout and branch stay on disk for later inspection or cleanup, and the record still drops (MCP close results report `worktree.removed: false`). The bridge never deletes the branch: it may hold agent commits. REST `DELETE` stays 204 either way.

## MCP tools

`POST /mcp` is stateless JSON-RPC 2.0 (`initialize`, `ping`, `tools/list`, `tools/call`; notifications get 202; GET is 405).

| Tool | Purpose |
| --- | --- |
| `herdr_status` | herdr reachability + raw status text |
| `herdr_list_kinds` | kinds registry |
| `herdr_start_session` | create workspace + agent, optional task (`mode: "poteto"`, `idempotencyKey`, `wait`, `waitFor` (omp only), `focus`, `ttlMs`, `model`, `intent`, `worktree`) |
| `herdr_list_models` | discover models for a kind (`kind`, `q` substring filter; omp only, other kinds return empty + note) |
| `herdr_list_sessions` | tracked sessions + live state |
| `herdr_get_session` | one session + live info |
| `herdr_prompt` | send a prompt (`queue: true` overrides the 409 `agent_busy` rejection for a working agent; omp-only `waitFor` polls settled output for a result string, result gains `waitFor: {match, matched, timedOut, unstableMatch}`) |
| `herdr_read_output` | read recent output, optionally incremental via `cursor` (returns `{id, text, cursor, reset}`) |
| `herdr_wait` | wait for states |
| `herdr_send_keys` | send raw keys |
| `herdr_focus_session` | bring the session front in attached classic herdr TUI clients |
| `herdr_close_session` | close workspace, drop record; for worktree sessions the result gains `worktree: {branch, path, removed}` |

MCP Apps UI cards. Two `ui://` HTML resources render in hosts that support MCP Apps: `ui://herdr-bridge/sessions.html` (sessions dashboard, linked from `herdr_list_sessions` and `herdr_close_session`) and `ui://herdr-bridge/session.html` (one session with its fields, recent output, and a prompt box, linked from `herdr_start_session`, `herdr_get_session`, `herdr_prompt`, and `herdr_read_output`). Object tool results also carry the same value as `structuredContent`. Hosts without MCP Apps support ignore the `_meta.ui` linkage and the resources, and keep working from the text results alone. Cards need a user-started host turn (the Grok connector used here only works on user turns), and they never carry a token: the card talks to its host over `postMessage`, and the host forwards tool calls to this server with its own auth.

## Model selection

Remote clients never hardcode provider/model IDs. Resolution happens on the bridge box at session start, so the owner's alias file is the durable contract; exact pins stored in a client prompt go stale as catalogs churn.

- Omit `model` and `intent` to use on-box defaults.
- `intent: "fast" | "balanced" | "deep"` picks the owner's configured model for that intent.
- `model: "opus"` is a fuzzy name the agent CLI resolves, or `"provider/model"` for an exact pin.
- Resolution order: `model` beats `intent`. One level of alias expansion only. An intent resolves through `intents` first, then its target is expanded through `aliases`.
- The resolved model becomes `--model <resolved>` before `agentArgs` for both kinds. An explicit `agentArgs` `--model` (or `--model=...`) wins and the resolved pair is dropped.
- Alias file: `HERDR_BRIDGE_MODEL_ALIASES_FILE`, else `<stateDir>/model-aliases.json`. Shape: `{"aliases": {"cheap": "deepseek-v4-flash"}, "intents": {"fast": "cheap"}}`. Read fresh on every start, so owner edits apply immediately. A missing or corrupt file means empty maps.
- omp-only preflight (the warnings below never block the start; the model policy bullet is the exception): the bridge runs `omp models find <last-segment> --json`. Warnings merge into the start result `warnings` on every path, including blocked 202s:
  - `model_not_found:<resolved>` when the catalog has no match.
  - `model_check_failed` when the omp binary is missing, fails, times out, or returns unparseable output.
  - `intent_undefined:<intent>` when `intent` is set but absent from the alias file; no `--model` flag is sent in that case.
- OMP model policy: on OMP, only Chinese models (DeepSeek, Qwen, GLM, Kimi, MiniMax) and Muse (Meta muse-ember) are allowed. Anthropic, OpenAI, and Gemini families are banned (`claude|opus|sonnet|haiku|gpt-|openai|gemini|anthropic|codex`, or providers `anthropic`, `openai`, `openai-codex`, `google`, `google-antigravity`, `antigravity-cli`). The check runs on the final resolved string (post-alias) and on omp preflight hits, before any workspace is created: a banned model fails fast with 400 `model_policy_blocked` and creates nothing. Mixed preflight hits that include an allowed model proceed with a `model_policy_matches_banned:<count>` warning. Claude-kind sessions are exempt. A session with no resolved model is not policed; omp's internal role config (`modelRoles`) is owner configuration and should be aligned with this policy separately.
- Discovery: `GET /v1/models?kind=omp&q=flash` (REST) or `herdr_list_models` (MCP) returns `{kind, models: [{provider, id, selector, name, contextWindow, maxTokens, thinking, allowed}], excludedByPolicy}` from `omp models ls --json`, cached in memory for 5 minutes. `q` is a case-insensitive substring over provider, id, selector, and name. Models banned by the OMP model policy are excluded from the returned list (counted in `excludedByPolicy` within the query-filtered set); returned models carry `allowed: true`. Other kinds return an empty list with an explanatory `note`. A failed omp query returns 502 `models_unavailable`.

## Security model

- The server listens on loopback only (`127.0.0.1`, hard-coded; no env var widens the bind, and it never binds `0.0.0.0`). It is never an open server exposed to the internet.
- The only network exposure is `tailscale serve`, which publishes the loopback port to your tailnet only: reachable by authenticated tailnet members, NOT Funnel and NOT the public internet. Never run `tailscale funnel` for this service.
- The bearer token is required over Tailscale Serve by default. Every route except `/healthz` requires `Authorization: Bearer <token>`, compared in constant time. Serve authenticates devices to your tailnet; the token authenticates API callers. Both layers apply. The one exception is the opt-in Tailscale identity trust below, which is off unless the owner enables it.
- Authentication is handled locally and is fail-closed. If `HERDR_BRIDGE_TOKEN` is unset, the server loads or generates a local token file (path: `HERDR_BRIDGE_TOKEN_FILE`, else `<stateDir>/token` where stateDir defaults to `~/.local/state/herdr-bridge`). The token is 32 random bytes hex, the file is mode 0600 (directory 0700), it is gitignored, and it is reused across restarts. At boot the server prints only the token file path to stderr, never the token value. `HERDR_BRIDGE_ALLOW_INSECURE_LOOPBACK=1` disables auth for local tests only; never use it with `tailscale serve` running.
- How a remote client gets the token: the owner reads the token file on this machine once and copies it into the remote MCP client's env (`HERDR_BRIDGE_TOKEN`) out of band. No token is ever committed to this repo or shipped in `plugin.json` / `mcp.json` / `.mcp.json`.
- Per-client tokens: issue them on this machine with `node scripts/tokens.mjs add <label>` (the token prints once; only its sha256 hash is stored in `tokens.json`, mode 0600, directory 0700, at `HERDR_BRIDGE_TOKENS_FILE` or `<stateDir>/tokens.json`). The legacy token file value is seeded into the store as label `local` when the store is empty; `HERDR_BRIDGE_TOKEN`, when set, is accepted as label `env` and is never stored. `node scripts/tokens.mjs revoke <idOrLabel>` revokes a client immediately, with no restart. Token management is local-only CLI work; there is no token-management HTTP API.
- Audit log: every request appends one JSON line to `audit.log` (`HERDR_BRIDGE_AUDIT_LOG` or `<stateDir>/audit.log`, mode 0600) with the timestamp, token label, method, pathname, session id when present, status, and error code when present. Reaper events are logged under token label `system`. Token values, request bodies, and prompt text are never logged.
- Opt-in Tailscale identity trust (off by default): set `HERDR_BRIDGE_TRUST_TAILSCALE_USER` to a comma-separated list of Tailscale user logins (for example `rubybear-lgtm@github`) and a request that arrives through Tailscale Serve with no valid bearer is authenticated when the Serve-injected `Tailscale-User-Login` header matches an entry on the list. Matching is case-insensitive and trimmed. A valid bearer always wins and keeps its own label; the `HERDR_BRIDGE_ALLOW_INSECURE_LOOPBACK=1` bypass keeps its existing precedence. Identity-trusted requests are audited with the label `tailscale:<login as sent>`, token values are never logged, and no token is minted. Requests through Serve carry Serve-injected identity headers, and a client-forged `Tailscale-User-Login` sent through Serve is overwritten with the real login (measured on this box), so the header cannot be spoofed through Serve. The trust is per user, not per device: any device signed in as a listed user on the tailnet qualifies. It applies only on the Serve path, and never through Funnel, which injects no identity headers (never use Funnel for this service). Caveat: a direct loopback request carries no Serve headers, but a local process could forge the header, so identity trust does not protect against local processes. Local processes are already trusted at the OS level on this box, so that caveat changes nothing here; do not enable this mode to defend against a hostile local process.
- JWT was considered and rejected. The issuer and verifier would be the same local server, so signatures add no trust boundary. Revocation would still need a local store, making per-client opaque tokens simpler. Static MCP clients hold a fixed bearer token and cannot refresh short-lived JWTs.
- Rotate a per-client token by revoking it (`node scripts/tokens.mjs revoke <idOrLabel>`) and issuing a replacement with `add`. Rotate the local shim token by deleting the token file and restarting the server; it generates a fresh one, then update your clients.
- Anyone holding the token can drive herdr on this machine, so treat it like a password.
- `cwd` on create must be absolute, exist, and sit under `HERDR_BRIDGE_ROOTS` (colon-separated, default `~/Documents/dev`).

## Why delegate

Remote agents pay per token. A local Claude Code / OMP session on this machine runs under its subscription. Routing long coding loops (edit, test, debug) to a local session keeps the remote agent for orchestration and judgment, and moves the bulk token spend home.

## Limits

- One machine, one herdr server. The bridge only ever talks to the local `herdr` binary (`HERDR_BIN` overrides the path).
- Requires `herdr` installed and, for real work, its server (the bridge spawns it detached if `workspace list` reports it down, then polls).
- Sessions persist in a single JSON file (`HERDR_BRIDGE_STATE_FILE`, default `~/.local/state/herdr-bridge/sessions.json`), written atomically. Fine for one operator; not a fleet store.
- Live agent state is best-effort per request (`unknown` when herdr does not answer).
- Agent names must be unique. When the sanitized name is already taken by a tracked session or a live herdr agent, the bridge picks the first free `-2`, `-3`, ... suffix (truncated to 32 chars) and the start result carries `agent_name_suffixed:<base>-><chosen>`. Prompting a working agent fails with 409 `agent_busy`; send `queue: true` to prompt anyway. The busy check is a snapshot, not a lock, so herdr can still reject a prompt that lands on a blocked agent. The guard only fires when herdr reports `working`. For OMP-led sessions herdr currently has no detection manifest (`herdr agent explain` shows `default_known_agent_idle_fallback`) and reports `idle` during generation and tool waits, so the rejection may not trigger live for OMP; it still applies wherever herdr does report `working`.
- Focus targets the classic herdr server (`~/.config/herdr/herdr.sock`). It brings the workspace front for TUI clients attached to that server (plain `herdr`). It does not create terminals in the separate `herdr-core` app (`hc` terminals, `/run/user/1000/herdr-core/default.sock`).
- First Claude Code session in a folder stops at Claude's "Trust this folder?" dialog. Herdr reports it as `blocked` and `agent start` returns `agent_not_ready`. The bridge returns HTTP 202 with the session record and `blocked: true` instead of failing the create; trust the folder once (locally in a terminal, or via `herdr_send_keys` after reading the pane), then prompt the session. Never answer a blocked approval UI blind: read `herdr_read_output` first. For `kind: "claude"`, creates also carry a `claude_folder_not_trusted` warning when `~/.claude.json` shows the folder untrusted; the warning never blocks the start.
- Sessions can carry a TTL: pass `ttlMs` on create and the record gains `expiresAt`. A background reaper (`HERDR_BRIDGE_REAP_INTERVAL_MS`, default 60000; 0 or invalid disables it) closes expired sessions and drops their records even when the close fails. Idempotent replays do not extend `expiresAt`.
- TypeScript runs via Node type stripping: keep syntax erasable (no enums, namespaces, or parameter properties).
- Session cap: `HERDR_BRIDGE_MAX_SESSIONS` (integer > 0; unset, 0, or invalid means unbounded). At the cap, creates fail with 429 `max_sessions_reached` after any idempotency replay is served, so retries of an existing key still return their session.
- Boot reconciliation: at startup, if tracked sessions exist, the bridge lists herdr workspaces and drops records whose workspace no longer exists (for example after a herdr server restart), auditing each drop as `reconcile_drop` under token label `system`. A failed workspace list is a no-op; reconciliation never blocks `/healthz`.

## Configuration

See `.env.example`. `HERDR_BRIDGE_PORT` (7717), `HERDR_BRIDGE_ROOTS`, `HERDR_BRIDGE_STATE_FILE`, and `HERDR_BIN` are optional. `HERDR_BRIDGE_TRUST_TAILSCALE_USER` (empty by default, which keeps Tailscale identity trust off) takes a comma-separated list of Tailscale user logins for the opt-in identity trust described under Security model. Token and audit paths default under the state directory: `HERDR_BRIDGE_TOKENS_FILE`, `HERDR_BRIDGE_AUDIT_LOG`, `HERDR_BRIDGE_REAP_INTERVAL_MS` (60000), and `HERDR_BRIDGE_CLAUDE_CONFIG` (`~/.claude.json`) override them. `HERDR_BRIDGE_MODEL_ALIASES_FILE` overrides the model alias file path (default `<stateDir>/model-aliases.json`) and `HERDR_BRIDGE_OMP_BIN` overrides the omp binary used for model preflight and discovery (default `omp`). `HERDR_BRIDGE_MAX_SESSIONS` caps tracked sessions (integer > 0; unset, 0, or invalid means unbounded; at the cap creates fail with 429 `max_sessions_reached`). For a supervised install, copy `deploy/herdr-bridge.service.example` to `~/.config/systemd/user/` and fill in the token.
