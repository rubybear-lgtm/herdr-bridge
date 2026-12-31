---
name: delegate-to-herdr
description: Delegate a coding task to a local Claude Code or OMP session via the herdr-bridge MCP tools, so the work runs on this machine's subscription instead of burning the calling agent's usage. Use when a task is substantial coding work (edits, debugging, tests, refactors) that a local agent session can carry, and the bridge tools (herdr_start_session et al.) are available.
---

# Delegate to Herdr

herdr-bridge runs coding-agent sessions (Claude Code, OMP) on the machine
that hosts Herdr, driven through MCP tools or the REST API on loopback,
published to the tailnet with Tailscale Serve. Delegating moves the token
spend to that machine's Claude/OMP subscription.

## When to delegate

- The task is real coding work: change code, run tests, debug a failure.
- The calling agent would otherwise burn its own usage on long tool loops.
- The repo lives on the bridge machine (cwd is under its allowed roots).

Do not delegate one-shot questions, chat, or anything needing the calling
agent's own context unless you pass that context in the task text.

## Workflow

1. Pick a kind: `claude` or `omp` (`herdr_list_kinds` shows what exists).
2. Start a session with `herdr_start_session`:
   - `kind`, `cwd` (absolute, under the bridge roots), `task` (self-contained;
     the local agent does not see your conversation).
   - `mode: "poteto"` pins poteto-mode in the session. Prefer it.
   - `idempotencyKey`: set one per task so a retry never creates a second
     workspace for the same job.
   - `wait: true` + `timeoutMs` if you want the first prompt to complete
     before returning; otherwise poll.
   - On OMP sessions, prefer `waitFor` over `wait: true`: herdr has no OMP
     detection manifest, so its `--wait` gate can stall on a prompt that was
     submitted and ran. `waitFor` submits without `--wait` and polls output
     until your string appears more often than before submit in settled
     output (deadline `timeoutMs`, default 120000). Settled means five
     consecutive identical reads, 1s apart (>=4s of unchanged pane while
     the marker is present), all show the increased count, and the
     accepting read shows no omp working indicators in the pane tail
     (`Working…` or `Running ...` status lines, or an elapsed `Ns` timer
     in the `╭──` status border). Stability does not accumulate while
     the pane looks working, so a string restated in a plan or during a
     silent generation pause with `Working…` on screen does not match;
     neither does one restated while the pane keeps changing. The
     working-indicator heuristic is omp-TUI-specific and may drift with
     omp UI changes. The result gains
     `waitFor: {match, matched, timedOut, unstableMatch}`; on timeout
     `unstableMatch: true` means the string was present at the deadline
     but output never settled, and `false` means it was absent (matched
     results also carry `unstableMatch: false`). Still verify the output
     before treating the prompt as done, because a tool wait silent for
     more than 4s with no working indicators can settle early. Pick a
     string that does not appear in
     the prompt text itself (a hash, a generated token, file contents), or
     pane echo
     of the prompt can satisfy the match before the agent does any work.
     Without `waitFor`, prompt without `wait` and poll `herdr_read_output`
     instead. `waitFor` on a non-omp session is a 400 `validation_error`.
   - `focus: true` only when a human watching the classic herdr TUI should
     be brought to this session. Focus does not create terminals in the
     separate herdr-core (`hc`) app; bridge sessions are invisible there.
   - Omit model unless the human asked. Prefer intent over fuzzy over exact pin. Never store exact model IDs in saved prompts. Check herdr_list_models in the same session of work if a specific capability is needed. On OMP, never request Anthropic, OpenAI, or Gemini models; the bridge rejects them with `model_policy_blocked`. Use intent, or fuzzy Chinese (DeepSeek, Qwen, GLM, Kimi, MiniMax) or Muse names instead.
3. Poll progress with `herdr_wait` (until idle/blocked states) and
   `herdr_read_output` to read what the local agent produced. For long
   tasks, pass the `cursor` from the previous `herdr_read_output` result
   back in: only new text since then returns (`reset: false`; empty text
   means nothing new). A first, unknown, or expired cursor returns a full
   snapshot with `reset: true`; keep `lines` stable across polls.
   - For parallel edits to the same repo, start with `worktree: true`:
     the agent gets its own linked worktree checkout (branch
     `herdr/<name>`, path `<repoRoot>-herdr-<name>`, session `cwd` set to
     the checkout) instead of sharing your checkout. Closing removes a
     clean checkout and always keeps the branch; a dirty checkout is
     retained on disk (`worktree.removed: false` on the close result).
4. Send follow-ups with `herdr_prompt`; use `herdr_send_keys` only for raw
   keys (Escape, Enter, Ctrl-C).
5. Verify the result yourself (diff, tests) before trusting it.
6. Close with `herdr_close_session` when done. Always close; workspaces
   left running hold panes and confuse later sessions.

## Safety

- Never prompt an agent that `herdr_wait`/output shows as blocked or waiting
  on a human question. Read the output, answer the question, then prompt.
- Prompting a working agent is rejected with `agent_busy` (409) unless
  `queue: true` is truly intended. The busy check is a live-state snapshot,
  not a lock, so a queued prompt can still land on a blocked agent.
- On OMP, an `agent_prompt_stalled` result (`{stalled: true, submitted: true}`)
  means the prompt was submitted but herdr observed no working state within
  5s (its known OMP detection fallback). Read `herdr_read_output` before
  resubmitting; do not assume the prompt was lost.
- Duplicate labels get suffixed agent names (`-2`, `-3`, ...). The create
  result carries an `agent_name_suffixed:<base>-><chosen>` warning and the
  session record holds the chosen name; use that name, not the label.
- A blocked start returns HTTP 202 (REST) with the session record,
  `blocked: true`, and an `agent_not_ready` error (MCP: same fields on the
  tool result). It means the agent is blocked during startup (for Claude:
  the folder-trust dialog, or a first-run renderer prompt), and no task
  prompt was sent. Read the output first. Dismiss a startup prompt with
  `herdr_send_keys` only after reading what it asks, or have the owner
  trust the folder once. The session record persists, so prompt or close
  it after resolving the prompt. A `claude_folder_not_trusted` warning on
  a Claude create also means the folder-trust dialog is likely waiting.
- Verify the session `id` before prompting or closing. Only close sessions
  this bridge created (tracked records); the bridge refuses unknown ids.
- Keep tasks self-contained: cwd, goal, constraints, and how to verify.
- Secrets never go in task text. The bridge token lives in client config
  (`HERDR_BRIDGE_TOKEN`), never in prompts or plugin files.

## Configuration

- `HERDR_BRIDGE_URL`: bridge base URL. Local: `http://127.0.0.1:7717`.
  Remote (tailnet): `https://<host>.tailnet.ts.net:8445`.
- `HERDR_BRIDGE_TOKEN`: bearer token for every call except `/healthz`.
  The server generates one locally on first start (token file, mode 0600,
  under `~/.local/state/herdr-bridge/token` by default) when the env var is
  unset. Local stdio clients read that file automatically. A remote client
  owner copies the token into their MCP client env once, out of band. The
  shipped `mcp.json` leaves it blank on purpose; never commit a real token.
  Per-client tokens are issued locally by the owner with
  `scripts/tokens.mjs add <label>` (hashed at rest, revoked with
  `scripts/tokens.mjs revoke <idOrLabel>`); there is no token-management
  HTTP API. The bridge writes a JSONL audit log (`audit.log`, token
  labels only, never token values or prompt text).
- A secretless connector mode also exists: when the owner enables
  `HERDR_BRIDGE_TRUST_TAILSCALE_USER` with their Tailscale login, a client
  reaching the bridge through Tailscale Serve needs no bearer token. It is
  owner-enabled, off by default, and audited as `tailscale:<login>`.
  Combined use: prefer connector tools in user-started turns when present,
  and fall back to calling the bridge from your own computer with a vault
  bearer token in routines, wakes, and turns where the connector is absent.
  Same workflow either way.

Full endpoint and tool reference: [references/api.md](references/api.md).
