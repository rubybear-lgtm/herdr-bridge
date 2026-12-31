# Changelog

## 0.2.0 — 2026-12-31

Feature release. No breaking API changes; version bumped from 0.1.0 to
mark the accumulated post-initial feature set.

- Model selection: `model`/`intent` on session start, resolved box-side
  through `model-aliases.json`; `GET /v1/models` and `herdr_list_models`
  discovery with a 5-minute catalog cache.
- OMP model policy: Anthropic, OpenAI, and Gemini families rejected on
  OMP with `model_policy_blocked` before workspace creation. Allowed:
  Chinese providers (DeepSeek, Qwen, GLM, Kimi, MiniMax) and Muse.
- Per-client bearer tokens hashed at rest (`scripts/tokens.mjs`
  add/list/revoke, revocation without restart) and an append-only audit
  log that never records secrets. JWT considered and rejected (see README).
- Session TTL (`ttlMs`/`expiresAt`) with a background reaper.
- Blocked agent starts return HTTP 202 with the session record instead
  of failing the create; Claude folder-trust preflight warning.
- Focus flag on create plus `POST /v1/sessions/:id/focus` and
  `herdr_focus_session` for classic Herdr TUI clients.
- Herdr agent-start timeout clamped to Herdr's 300000ms cap.
- Agent name collision suffixing with `agent_name_suffixed:` warnings.
- Prompt busy policy: 409 `agent_busy` while working, `queue: true` to
  override.
- OMP `waitFor`: submit-without-wait plus settled-output matching (5
  identical reads, no `Working…`/`Running` pane indicators), and bare
  OMP `agent_prompt_stalled` converted to a submitted result.
- MCP Apps UI cards: sessions dashboard and session detail resources
  (`ui://herdr-bridge/*.html`) linked from six tools, with
  `structuredContent` on object results and a dark/light restyle.
- Opt-in Tailscale identity trust (`HERDR_BRIDGE_TRUST_TAILSCALE_USER`)
  for secretless connector clients, off by default.
- Claude marketplace manifest corrected to `.claude-plugin/marketplace.json`
  with owner and description; `docs/grok-bot.md` setup guide, including
  the combined connector-plus-vault-token path.
- GitHub Actions CI and a gated live smoke script (`scripts/smoke-live.sh`).
- Incremental output cursor on session reads (line-diff deltas instead of
  full snapshots on every poll).
- Worktree-isolated sessions (`worktree: true`) with dirty-checkout
  retained close semantics. Branches are never deleted by the bridge.
- Lifecycle hardening: `HERDR_BRIDGE_MAX_SESSIONS` cap (429) and boot-time
  reconciliation of records whose Herdr workspace is gone.

## 0.1.0 — 2026-12-31

Initial release: loopback REST + stateless MCP bridge to the local Herdr
CLI for Claude Code and OMP sessions, poteto-mode preamble, focus flag,
idempotent creates, fake-Herdr test suite, Agent Plugins 1.0 packaging.
