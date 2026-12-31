# herdr-bridge API reference

Base URL: loopback `http://127.0.0.1:7717`, or over the tailnet via
Tailscale Serve, e.g. `https://studio.tailfc5c87.ts.net:8445`.
Every endpoint except `GET /healthz` requires
`Authorization: Bearer <HERDR_BRIDGE_TOKEN>`.

## REST

| Method | Path | Body / params | Returns |
| --- | --- | --- | --- |
| GET | `/healthz` | — (no auth) | `{ok, herdr}` |
| GET | `/v1/status` | — | `{server, status, version}` (raw herdr text) |
| GET | `/v1/kinds` | — | `{kinds: [{kind, herdrKind, label}]}` |
| GET | `/v1/models?kind=omp&q=flash` | `kind?` (default `omp`), `q?` substring filter | `{kind, models: [{provider, id, selector, name, contextWindow, maxTokens, thinking, allowed}], excludedByPolicy}`. OMP policy-banned models are excluded and counted in `excludedByPolicy` (within the query-filtered set). Other kinds return `models: []` plus an explanatory `note`. omp query failure is 502 `models_unavailable` |
| POST | `/v1/sessions` | `{kind, cwd, task?, label?, mode?, idempotencyKey?, wait?, waitFor?, timeoutMs?, ttlMs?, agentArgs?, focus?, model?, intent?, worktree?}` | session (201; 200 on idempotent replay), plus `prompt` when a task was sent. `focus: true` brings the workspace front in attached classic herdr TUI clients. `worktree: true` runs the agent in a linked worktree checkout (see below). At the `HERDR_BRIDGE_MAX_SESSIONS` cap, non-replay creates fail with 429 `max_sessions_reached`. `ttlMs` (finite, > 0) sets `expiresAt`; expired sessions are reaped. When the agent start is blocked (`agent_not_ready`), returns 202 with the session, `created: true`, `blocked: true`, and `error`, and sends no prompt. Claude creates for untrusted folders add `warnings: ["claude_folder_not_trusted"]`. Model selection resolves on the bridge box (see below); start results may carry model `warnings` on every path, including blocked 202s. If the sanitized agent name is already taken (tracked session or live herdr agent), the bridge suffixes it (`-2`, `-3`, ..., truncated to 32 chars) and adds `agent_name_suffixed:<base>-><chosen>` to `warnings` |
| GET | `/v1/sessions` | — | `{sessions: [...]}` with best-effort `liveState` |
| GET | `/v1/sessions/:id` | — | session + `live` agent info |
| POST | `/v1/sessions/:id/prompt` | `{text, mode?, wait?, waitFor?, timeoutMs?, queue?}` | `{result}`. 409 `agent_busy` when the agent's live state is `working`, unless `queue: true`. OMP `waitFor` adds `result.waitFor: {match, matched, timedOut, unstableMatch}`; an omp `agent_prompt_stalled` converts to a 200 `{stalled: true, submitted: true, code, note}` result (see below) |
| GET | `/v1/sessions/:id/output?lines=120&cursor=<cursor>` | — | `{text, cursor, reset}`. First, unknown, or other-session cursor: full snapshot with `reset: true` and a fresh cursor. Known cursor: line-diff delta since that cursor last saw (new/changed middle lines; repeated head/tail lines such as status boilerplate excluded), `reset: false`; empty `text` means nothing new. No common lines: full snapshot with `reset: true` under the same cursor, so treat any `reset: true` delta as a full snapshot. Keep `lines` stable across polls of one cursor. |
| POST | `/v1/sessions/:id/wait` | `{timeoutMs?, states?}` | `{result}` |
| POST | `/v1/sessions/:id/keys` | `{keys: [string]}` | `{result}` |
| POST | `/v1/sessions/:id/focus` | — | `{result}` with `focused: true`; brings workspace and agent pane front in classic TUI clients |
| DELETE | `/v1/sessions/:id` | — | 204, closes the herdr workspace. Worktree sessions remove the checkout when clean (dirty checkouts fall back to workspace close, checkout retained); the branch is never deleted. |

Model params on create: `model` (fuzzy name or `provider/model` pin) wins
over `intent` (`fast|balanced|deep`). Both resolve on the bridge box through
`<stateDir>/model-aliases.json` (`HERDR_BRIDGE_MODEL_ALIASES_FILE`) with one
level of alias expansion, read fresh on every start; see the README model
selection section for the file shape. The resolved model is passed as
`--model <resolved>` before `agentArgs`, unless `agentArgs` already sets
`--model`. Start `warnings` may include `intent_undefined:<intent>`,
`model_not_found:<resolved>`, `model_check_failed`, and
`model_policy_matches_banned:<count>`; they appear on success and blocked
202 responses alike. On `kind: "omp"` only, Anthropic/OpenAI/Gemini models
are banned: a resolved (post-alias) banned model, or an omp preflight whose
hits are all banned, fails before any workspace is created with 400
`model_policy_blocked`. Allowed OMP models are Chinese providers (DeepSeek,
Qwen, GLM, Kimi, MiniMax) and Muse. Claude-kind creates are exempt, and a
create with no resolved model is not policed (omp internal `modelRoles` are
owner config).

`kind` is `claude` or `omp`. `cwd` must be absolute, exist, and sit under
`HERDR_BRIDGE_ROOTS`. `mode: "poteto"` prepends the poteto-mode pin
preamble to the task text. Prompting an agent whose live state is
`working` fails with 409 `agent_busy` unless `queue: true` is sent; the
check is a snapshot, not a lock, so state can change before herdr accepts
the prompt and herdr's own `agent_blocked` still applies. Errors are
`{error: {code, message}}`; herdr errors pass their code through (502, or
409 for `agent_blocked` / `agent_not_ready` / `agent_busy`); validation
is 400; unknown routes are 404. Creates at the
`HERDR_BRIDGE_MAX_SESSIONS` cap fail with 429 `max_sessions_reached`
(idempotent replays of an existing key still succeed).

Worktree sessions: `worktree: true` on create requires `cwd` inside a git
repo (400 `worktree_not_git` otherwise). The bridge creates branch
`herdr/<name>` at `<repoRoot>-herdr-<name>` and the session record gains
`worktree: {branch, path, repoRoot}` with `cwd` set to the checkout path.
Closing runs `herdr worktree remove` (clean checkout: checkout deleted,
branch kept). A dirty checkout fails removal, so the bridge closes the
workspace only and retains the checkout and branch on disk; MCP close
results report `worktree.removed: false` in that case. The bridge never
deletes the branch.

OMP `waitFor` (prompt and create-with-task): herdr has no OMP detection
manifest (`herdr agent explain` shows `default_known_agent_idle_fallback`),
so herdr `--wait` can stall on a prompt that was submitted and ran. With
`waitFor: "<string>"` on an omp session, the bridge submits without
`--wait`, then polls output every 1s until the string occurs more often
than before submit in settled output or `timeoutMs` (default 120000)
elapses. Settled means five consecutive identical reads, 1s apart
(>=4s of unchanged pane while the marker is present), all show the
increased count, and the accepting read shows no omp working
indicators in the pane tail (`Working…` or `Running ...` status
lines, or an elapsed `Ns` timer in the `╭──` status border).
Stability does not accumulate while the pane looks working, so a
string restated in a plan or during a silent generation pause with
`Working…` on screen does not match; neither does one restated while
the pane keeps changing. The working-indicator heuristic is
omp-TUI-specific and may drift with omp UI changes. The
prompt result gains `waitFor: {match, matched, timedOut, unstableMatch}`;
on timeout it still returns 200 with `matched: false`, because
submission succeeded, with `unstableMatch: true` when the string was
present at the deadline but output never settled and `unstableMatch:
false` when it was absent (matched results also carry
`unstableMatch: false`). Still verify the output before treating the
prompt as done, because a tool wait silent for more than 4s with no
working indicators can settle early.
Choose a string that does not appear in the prompt text itself (a hash,
generated token, or file contents); pane echo of the prompt can
otherwise satisfy the match before the agent does any work. `waitFor`
implies waiting regardless of `wait`. `waitFor` on
a non-omp session, or an empty `waitFor`, is 400 `validation_error` (on
create, before any workspace is created). Separately, an omp `--wait`
prompt that herdr reports as `agent_prompt_stalled` returns 200 with
`{stalled: true, submitted: true, code: "agent_prompt_stalled", note}`:
the prompt was submitted, so verify via output before resubmitting.
Non-omp stalls keep the herdr error (502 `agent_prompt_stalled`).

## MCP (Streamable HTTP, POST /mcp)

Stateless JSON-RPC 2.0. Methods: `initialize`, `ping`, `tools/list`,
`tools/call`, `resources/list`, `resources/read`,
`resources/templates/list`; notifications get 202. GET /mcp is 405.

MCP Apps UI cards: `herdr_list_sessions` and `herdr_close_session` link to
`ui://herdr-bridge/sessions.html` (dashboard); `herdr_start_session`,
`herdr_get_session`, `herdr_prompt`, and `herdr_read_output` link to
`ui://herdr-bridge/session.html` (session detail with prompt box) via
`_meta.ui.resourceUri` in `tools/list`. Object results also carry
`structuredContent`. Hosts without MCP Apps support ignore the linkage
and use the text results.

| Tool | Arguments |
| --- | --- |
| `herdr_status` | — |
| `herdr_list_kinds` | — |
| `herdr_start_session` | `{kind, cwd, task?, label?, mode?, idempotencyKey?, wait?, waitFor?, timeoutMs?, ttlMs?, agentArgs?, focus?, model?, intent?, worktree?}` (result includes `blocked`/`error` on a blocked start, and `warnings` when non-empty; OMP policy-banned resolved models fail with `model_policy_blocked` before any workspace is created; omp-only `waitFor` applies to the create-time task prompt; `worktree: true` adds `worktree: {branch, path, repoRoot}` to the session record and sets `cwd` to the checkout path, 400 `worktree_not_git` when `cwd` is not in a git repo; at the session cap, 429 `max_sessions_reached`) |
| `herdr_list_models` | `{kind?, q?}` (omp catalog with policy-banned models excluded and counted in `excludedByPolicy`; other kinds return empty + `note`) |
| `herdr_list_sessions` | — |
| `herdr_get_session` | `{id}` |
| `herdr_prompt` | `{id, text, mode?, wait?, waitFor?, timeoutMs?, queue?}` (`agent_busy` rejection when the agent is working, unless `queue: true`; omp-only `waitFor` result gains `waitFor: {match, matched, timedOut, unstableMatch}`; omp `agent_prompt_stalled` returns `{stalled: true, submitted: true, code, note}`) |
| `herdr_read_output` | `{id, lines?, cursor?}` returns `{id, text, cursor, reset}`; pass a previous `cursor` for an incremental delta (`reset: false`), otherwise a full snapshot (`reset: true`) |
| `herdr_wait` | `{id, timeoutMs?, states?}` |
| `herdr_send_keys` | `{id, keys}` |
| `herdr_focus_session` | `{id}` |
| `herdr_close_session` | `{id}` returns `{closed: true, id}`; for worktree sessions it also gains `worktree: {branch, path, removed}` (`removed: false` when a dirty checkout was retained after the workspace-close fallback). The branch is never deleted. |

`tools/call` returns `content: [{type: "text", text: <JSON>}]`, with
`isError: true` and the error JSON in the text payload on failure.

## curl examples (tailnet)

Replace the host with your bridge machine's tailnet name and port 8445.

```bash
export HB=https://studio.tailfc5c87.ts.net:8445
export T=<your HERDR_BRIDGE_TOKEN>

curl -s $HB/v1/kinds -H "Authorization: Bearer $T"

curl -s -X POST $HB/v1/sessions \
  -H "Authorization: Bearer $T" -H 'content-type: application/json' \
  -d '{"kind":"omp","cwd":"/home/ruby/Documents/dev/myrepo","task":"Run the tests and fix failures","mode":"poteto","idempotencyKey":"job-42"}'

curl -s $HB/v1/sessions/<id>/output?lines=120 -H "Authorization: Bearer $T"

curl -s -X POST $HB/v1/sessions/<id>/wait \
  -H "Authorization: Bearer $T" -H 'content-type: application/json' \
  -d '{"timeoutMs":120000}'

curl -s -X DELETE $HB/v1/sessions/<id> -H "Authorization: Bearer $T"
```

## MCP over curl

```bash
curl -s -X POST $HB/mcp \
  -H "Authorization: Bearer $T" -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"herdr_list_kinds","arguments":{}}}'
```
