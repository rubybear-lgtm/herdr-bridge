#!/usr/bin/env node
// Fake `herdr` CLI for tests: emits JSON envelopes like the real CLI and
// appends every invocation as a JSON line to $FAKE_HERDR_LOG.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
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
function logArgvList() {
  const log = process.env.FAKE_HERDR_LOG;
  if (!log || !existsSync(log)) return [];
  try {
    return readFileSync(log, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        try {
          const a = JSON.parse(line).argv;
          return Array.isArray(a) ? a : [];
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
}
function logHasPrompt(name) {
  return logArgvList().some((a) => a[0] === 'agent' && a[1] === 'prompt' && a[2] === name);
}
function promptCountFor(name) {
  return logArgvList().filter((a) => a[0] === 'agent' && a[1] === 'prompt' && a[2] === name).length;
}
/** Prior `agent read` lines for this name. This invocation's own line was
 * already appended above, so subtract it. */
function priorReadCount(name) {
  const n = logArgvList().filter((a) => a[0] === 'agent' && a[1] === 'read' && a[2] === name).length;
  return Math.max(0, n - 1);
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
} else if (cmd === 'worktree' && sub === 'create') {
  const label = argValue('--label') ?? '';
  const safeLabel = label.replace(/[^a-zA-Z0-9_-]+/g, '-') || randomUUID().slice(0, 8);
  const id = `ws-wt-${safeLabel}`;
  const wtPath = argValue('--path') ?? '';
  out({
    result: {
      workspace: {
        workspace_id: id,
        worktree: {
          checkout_path: wtPath,
          is_linked_worktree: true,
          repo_root: argValue('--cwd') ?? '',
        },
      },
      tab: { tab_id: `tab-${id}` },
      root_pane: { pane_id: `pane-${id}`, cwd: wtPath },
    },
  });
} else if (cmd === 'worktree' && sub === 'remove') {
  const id = argValue('--workspace') ?? argv[2] ?? '';
  if (String(id).includes('wt-dirty') || process.env.FAKE_WT_DIRTY === '1') {
    fail('dirty_worktree_requires_force', 'worktree is dirty; pass --force to remove it');
  }
  out({ result: { type: 'worktree_removed', workspace_id: id } });
} else if (cmd === 'agent' && sub === 'start') {
  if (String(argv[2] ?? '').includes('blocked-start')) {
    fail('agent_not_ready', 'agent blocked during startup');
  }
  const t = Number(argValue('--timeout') ?? 0);
  if (t > 300000) fail('invalid_agent_timeout', 'agent start timeout max is 300000ms');
  out({ result: { agent: argv[2], kind: argValue('--kind'), state: 'running' } });
} else if (cmd === 'agent' && sub === 'prompt') {
  if (argv.includes('--wait') && String(argv[2] ?? '').includes('stall-')) {
    fail('agent_prompt_stalled', 'no working state observed');
  }
  out({ result: { ok: true, agent: argv[2] } });
} else if (cmd === 'agent' && sub === 'read') {
  const priorPrompts = promptCountFor(argv[2]);
  let text;
  if (String(argv[2] ?? '').includes('redraw-')) {
    // Redraw pane: not append-only. Prompt lines insert in the middle,
    // the head line drops, and the repeated STATUS tail stays at the end.
    text =
      priorPrompts === 0
        ? `fake output for ${argv[2]}\nSTATUS LINE\n`
        : Array.from({ length: priorPrompts }, (_, i) => `prompt-line-${i + 1}\n`).join('') +
          'STATUS LINE\n';
  } else {
    text = `fake output for ${argv[2]}\n`;
    const marker = process.env.FAKE_READ_MARKER;
    if (marker && logHasPrompt(argv[2])) text += `${marker}\n`;
    for (let i = 1; i <= priorPrompts; i++) text += `prompt-line-${i}\n`;
    // Unstable panes never repeat verbatim: every read carries a fresh tick.
    if (String(argv[2] ?? '').includes('unstable-')) text += ` tick${priorReadCount(argv[2])}`;
    // Echo panes are stable but always show the omp working indicator.
    if (String(argv[2] ?? '').includes('echo-')) text += '\n  Working…\n';
  }
  out({ result: { text } });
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
