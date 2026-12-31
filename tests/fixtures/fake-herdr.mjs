#!/usr/bin/env node
// Fake `herdr` CLI for tests: emits JSON envelopes like the real CLI and
// appends every invocation as a JSON line to $FAKE_HERDR_LOG.
import { appendFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const argv = process.argv.slice(2);
if (process.env.FAKE_HERDR_LOG) {
  appendFileSync(process.env.FAKE_HERDR_LOG, JSON.stringify({ argv }) + '\n');
}

function out(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}
function fail(code, message) {
  process.stdout.write(JSON.stringify({ error: { code, message } }) + '\n');
  process.exit(1);
}
function argValue(flag) {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : undefined;
}

const [cmd, sub] = argv;

if (cmd === '--version') {
  process.stdout.write('herdr-fake 0.0.0\n');
} else if (cmd === 'status') {
  process.stdout.write('fake herdr status ok\n');
} else if (cmd === 'server') {
  out({ result: { ok: true } });
} else if (cmd === 'workspace' && sub === 'list') {
  out({ result: { workspaces: [] } });
} else if (cmd === 'workspace' && sub === 'create') {
  const id = `ws-fake-${randomUUID().slice(0, 8)}`;
  out({
    result: {
      workspace: { workspace_id: id },
      root_pane: { pane_id: `pane-${id}` },
    },
  });
} else if (cmd === 'workspace' && sub === 'focus') {
  out({ result: { ok: true, focused: argv[2] } });
} else if (cmd === 'workspace' && sub === 'close') {
  out({ result: { ok: true, closed: argv[2] } });
} else if (cmd === 'agent' && sub === 'start') {
  if (String(argv[2] ?? '').includes('blocked-start')) {
    fail('agent_not_ready', 'agent blocked during startup');
  }
  const t = Number(argValue('--timeout') ?? 0);
  if (t > 300000) fail('invalid_agent_timeout', 'agent start timeout max is 300000ms');
  out({ result: { agent: argv[2], kind: argValue('--kind'), state: 'running' } });
} else if (cmd === 'agent' && sub === 'prompt') {
  out({ result: { ok: true, agent: argv[2] } });
} else if (cmd === 'agent' && sub === 'read') {
  out({ result: { text: `fake output for ${argv[2]}\n` } });
} else if (cmd === 'agent' && sub === 'get') {
  const state = String(argv[2] ?? '').includes('busy-') ? 'working' : 'idle';
  out({ result: { agent: { name: argv[2], agent: 'omp', agent_status: state }, type: 'agent_info' } });
} else if (cmd === 'agent' && sub === 'wait') {
  out({ result: { state: 'idle', agent: argv[2] } });
} else if (cmd === 'agent' && sub === 'send-keys') {
  out({ result: { ok: true, keys: argv.slice(3) } });
} else if (cmd === 'agent' && sub === 'focus') {
  out({ result: { ok: true, focused: argv[2] } });
} else if (cmd === 'agent' && sub === 'list') {
  out({ result: { agents: [] } });
} else {
  fail('unknown_command', `fake herdr: unhandled argv ${argv.join(' ')}`);
}
