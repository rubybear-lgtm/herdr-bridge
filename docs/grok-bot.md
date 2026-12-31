# Setting up Grok Bot on herdr-bridge

Goal: the bot installs this plugin, gains the `herdr_*` MCP tools and the
`delegate-to-herdr` skill, and delegates substantial coding tasks to a local
Claude Code or OMP poteto-mode session on the bridge machine instead of
spending its own usage. Wake path is manual. The bot delegates when a person
gives it a coding task in chat.

## State on the bridge machine (already done)

- Bridge server active under systemd (`herdr-bridge`), loopback `127.0.0.1:7717`.
- Tailscale Serve publishes it tailnet-only at
  `https://studio.tailfc5c87.ts.net:8445`. Never Funnel.
- A per-client token labelled `grok-bot` is issued. Its value lives only on
  this machine at `~/.local/state/herdr-bridge/grok-bot-token.txt` (mode 600).
  The owner copies it into the bot client's own MCP header config. It is
  never committed to this repo and never shipped in plugin files.
- Revoke any time with `node scripts/tokens.mjs revoke grok-bot`. Revocation
  applies without a server restart. Every call is in `audit.log` next to the
  token file, labelled `grok-bot`, with no secret values.

## Install the plugin in the bot client

Source repo: `https://github.com/rubybear-lgtm/herdr-bridge` (private). The
bot's GitHub identity needs read access to that repo, or the owner makes the
repo public. A bot that cannot clone it cannot install.

Claude-shape clients (marketplace lives in `.claude-plugin/marketplace.json`):

```bash
claude plugin marketplace add rubybear-lgtm/herdr-bridge
claude plugin install herdr-bridge@herdr-bridge
```

Portable Agent Plugins clients load the repo root as a plugin directory.
Root `plugin.json` plus `mcp.json` are the portable contract, and
`skills/delegate-to-herdr/` teaches the bot when and how to delegate.

## Connect MCP with auth

The shipped `mcp.json` has two entries.

- `herdr-bridge` (stdio shim): for clients running on the bridge machine.
  It reads the local token file automatically. No configuration needed there.
- `herdr-bridge-remote` (streamable HTTP):
  `https://studio.tailfc5c87.ts.net:8445/mcp`. This is the entry a remote
  bot uses. The bot device must be on the tailnet to resolve and reach that
  name. Off-tailnet it is unreachable by design.

Remote auth goes in the bot client's own MCP server header config, not in
this repo:

```text
Authorization: Bearer <value from grok-bot-token.txt on the bridge machine>
```

Agent Plugins forbids embedding credentials in plugin headers, so clients
that support custom headers must supply this one themselves. If the bot
client supports OAuth-style or env-var expansion in its local config, use
that. Never paste the token into chat, prompts, or committed files.

## Secretless connector path (owner-enabled)

For clients that cannot hold a bearer token, such as the Grok UI connector,
the owner can enable Tailscale identity trust on the bridge machine:

```text
HERDR_BRIDGE_TRUST_TAILSCALE_USER=rubybear-lgtm@github
```

Replace the login with the owner's own Tailscale user login. The server
reads this allowlist at boot, so enabling or changing it needs a bridge
restart. With it set, a request that arrives through Tailscale Serve needs
no `Authorization` header when the Serve-injected `Tailscale-User-Login`
matches an entry. A client-forged login header sent through Serve is
overwritten with the real login, so the header cannot be spoofed on that
path. Every identity-trusted call is audited with the label
`tailscale:<login>`. Leaving the variable empty keeps this path off, and
the bearer path below is unaffected either way.

The Grok UI then adds a secretless streamable HTTP connector pointing at:

```text
https://studio.tailfc5c87.ts.net:8445/mcp
```

No Authorization header and no token go into the connector. Limits of this
path: the connector works on user-started turns only. MCP UI cards (the
sessions dashboard and the per-session card linked from the session tools)
render where the host supports MCP Apps; elsewhere the same tools return
plain text results. Standard bearer clients keep working with their own labels
(a valid bearer always wins over the identity header). The main vault path
is unchanged: the `grok-bot` per-client token, its file location, and its
revocation flow above still apply to clients that use them. Never publish
this endpoint through Funnel; Funnel injects no identity headers.

## Combined path (recommended for Grok Bot)

Use both paths against the same bridge, chosen by turn type. No bridge
change is needed. Both auth modes coexist, and a valid bearer always wins
over the identity header.

- User-started turn with the connector present: use the secretless MCP
  connector tools directly. This is the MCP UI path.
- Routine, webhook wake, or any turn where the connector is absent: fall
  back to calling the bridge from the bot's own computer over HTTPS with
  the vault token (`Authorization: Bearer` injected by the vault, never
  typed into a connector). This path works in every turn type.
- Same delegation workflow either way: `herdr_start_session` with
  `mode: "poteto"`, an idempotency key per task, output verification, and
  always closing sessions you start. The audit log shows which path a
  call used, by label (`tailscale:<login>` vs `grok-bot`).

## First manual test

Give the bot a task like this in chat:

> Use herdr_list_kinds, then herdr_start_session with kind omp, mode poteto,
> cwd under /home/ruby/Documents/dev, and a self-contained task to create a
> file with a marker line. Wait for it, read the output, verify the file,
> then close the session. Report the session id and what you verified.

Expected behavior:

- Tools list shows the `herdr_*` tools after install and MCP connect.
- A session starts in classic Herdr. With `focus: true` it fronts in an
  attached classic `herdr` TUI. It does not appear in the `herdr-core`
  (`hc`) app terminals.
- A Claude start in an untrusted folder returns HTTP 202 with
  `blocked: true` and `warnings: ["claude_folder_not_trusted"]`. The bot
  reads output, handles the startup prompt by keys only after reading it,
  or asks the owner to trust the folder once.
- The bot closes the session when done. TTL (`ttlMs`) is the backstop.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| 401 on every tool | Token missing, wrong, or revoked. Reissue with `scripts/tokens.mjs add grok-bot` and update the client header. Check `audit.log` for the `grok-bot` label lines |
| Connection refused or DNS failure | Bot device off the tailnet. Join the tailnet or reach the bridge from a tailnet device. Do not switch to Funnel to fix this |
| Plugin install fails on marketplace | Marketplace file is `.claude-plugin/marketplace.json` in this repo. A client looking only at repo root for it is using the wrong path |
| Session started but invisible in Herdr app | Bridge targets the classic server (`~/.config/herdr/herdr.sock`), not `herdr-core`. Attach with plain `herdr` to the default session to watch |
| Blocked start | See the 202 flow above. Read output before sending any keys |
