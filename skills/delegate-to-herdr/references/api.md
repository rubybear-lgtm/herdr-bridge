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
| POST | `/v1/sessions` | `{kind, cwd, task?, label?, mode?, idempotencyKey?, wait?, timeoutMs?, ttlMs?, agentArgs?, focus?}` | session (201; 200 on idempotent replay), plus `prompt` when a task was sent. `focus: true` brings the workspace front in attached classic herdr TUI clients. `ttlMs` (finite, > 0) sets `expiresAt`; expired sessions are reaped. When the agent start is blocked (`agent_not_ready`), returns 202 with the session, `created: true`, `blocked: true`, and `error`, and sends no prompt. Claude creates for untrusted folders add `warnings: ["claude_folder_not_trusted"]` |
| GET | `/v1/sessions` | — | `{sessions: [...]}` with best-effort `liveState` |
| GET | `/v1/sessions/:id` | — | session + `live` agent info |
| POST | `/v1/sessions/:id/prompt` | `{text, mode?, wait?, timeoutMs?}` | `{result}` |
| GET | `/v1/sessions/:id/output?lines=120` | — | `{text}` |
| POST | `/v1/sessions/:id/wait` | `{timeoutMs?, states?}` | `{result}` |
| POST | `/v1/sessions/:id/keys` | `{keys: [string]}` | `{result}` |
| POST | `/v1/sessions/:id/focus` | — | `{result}` with `focused: true`; brings workspace and agent pane front in classic TUI clients |
| DELETE | `/v1/sessions/:id` | — | 204, closes the herdr workspace |

`kind` is `claude` or `omp`. `cwd` must be absolute, exist, and sit under
`HERDR_BRIDGE_ROOTS`. `mode: "poteto"` prepends the poteto-mode pin
preamble to the task text. Errors are `{error: {code, message}}`; herdr
errors pass their code through (502, or 409 for `agent_blocked` /
`agent_not_ready`); validation is 400; unknown routes are 404.

## MCP (Streamable HTTP, POST /mcp)

Stateless JSON-RPC 2.0. Methods: `initialize`, `ping`, `tools/list`,
`tools/call`; notifications get 202. GET /mcp is 405.

| Tool | Arguments |
| --- | --- |
| `herdr_status` | — |
| `herdr_list_kinds` | — |
| `herdr_start_session` | `{kind, cwd, task?, label?, mode?, idempotencyKey?, wait?, timeoutMs?, ttlMs?, agentArgs?, focus?}` (result includes `blocked`/`error` on a blocked start, and `warnings` when non-empty) |
| `herdr_list_sessions` | — |
| `herdr_get_session` | `{id}` |
| `herdr_prompt` | `{id, text, mode?, wait?, timeoutMs?}` |
| `herdr_read_output` | `{id, lines?}` |
| `herdr_wait` | `{id, timeoutMs?, states?}` |
| `herdr_send_keys` | `{id, keys}` |
| `herdr_focus_session` | `{id}` |
| `herdr_close_session` | `{id}` |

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
