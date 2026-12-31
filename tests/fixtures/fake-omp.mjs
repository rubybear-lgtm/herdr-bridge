#!/usr/bin/env node
// Fake `omp` CLI for tests: fixed 3-model catalog for `models ls/find --json`.
// Appends every invocation as a JSON line to $FAKE_OMP_LOG when set.
import { appendFileSync } from 'node:fs';

const argv = process.argv.slice(2);
if (process.env.FAKE_OMP_LOG) {
  appendFileSync(process.env.FAKE_OMP_LOG, JSON.stringify({ argv }) + '\n');
}

const CATALOG = [
  {
    provider: 'deepseek',
    kind: 'chat',
    id: 'deepseek-v4-flash',
    selector: 'deepseek/deepseek-v4-flash',
    name: 'DeepSeek V4 Flash',
    contextWindow: 1000000,
    maxTokens: 393000,
    reasoning: true,
    thinking: ['low', 'high', 'max'],
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  },
  {
    provider: 'antigravity-cli',
    id: 'claude-opus-5-5',
    selector: 'antigravity-cli/claude-opus-5-5',
    name: 'Claude Opus 5.5',
    contextWindow: 1000000,
    maxTokens: 128000,
    thinking: ['low', 'medium', 'high'],
  },
  {
    provider: 'deepseek',
    id: 'deepseek-v4-pro',
    selector: 'deepseek/deepseek-v4-pro',
    name: 'DeepSeek V4 Pro',
    contextWindow: 1000000,
    maxTokens: 393000,
    thinking: ['low', 'high', 'max'],
  },
];

function out(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

if (argv[0] === 'models' && argv[1] === 'ls' && argv[2] === '--json') {
  out({ models: CATALOG });
} else if (argv[0] === 'models' && argv[1] === 'find' && argv[3] === '--json' && argv[2]) {
  const q = argv[2].toLowerCase();
  const models = CATALOG.filter((m) =>
    `${m.provider} ${m.id} ${m.selector}`.toLowerCase().includes(q),
  );
  out({ models });
} else {
  process.stderr.write(`fake omp: unhandled argv ${argv.join(' ')}\n`);
  process.exit(1);
}
