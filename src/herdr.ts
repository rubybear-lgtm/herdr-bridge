// Herdr CLI adapter. Boundary discipline: this is the only module that
// shells out to `herdr`. Everything above it trusts typed results and
// handles HerdrError codes, never raw stdout shapes.
import { execFile, spawn } from 'node:child_process';

export class HerdrError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'HerdrError';
    this.code = code;
  }
}

export function herdrBin(): string {
  return process.env.HERDR_BIN || 'herdr';
}

interface Envelope {
  result?: unknown;
  error?: { code?: string; message?: string };
}

function parseEnvelope(text: string): Envelope | null {
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object') return parsed as Envelope;
    return null;
  } catch {
    return null;
  }
}

/** Run herdr and return raw stdout. Throws HerdrError on envelope errors or non-zero exit. */
export function runHerdrText(args: string[], timeoutMs = 30000): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  execFile(
    herdrBin(),
    args,
    { timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024 },
    (err, stdout, stderr) => {
      const out = String(stdout ?? '');
      const envelope = parseEnvelope(out) ?? parseEnvelope(String(stderr ?? ''));
      if (envelope?.error) {
        reject(
          new HerdrError(
            envelope.error.code || 'herdr_error',
            envelope.error.message || `herdr ${args.join(' ')} failed`,
          ),
        );
        return;
      }
      if (err) {
        const code =
          (err as NodeJS.ErrnoException).code === 'ENOENT'
            ? 'herdr_not_found'
            : 'herdr_exit';
        reject(new HerdrError(code, String(stderr || err.message || 'herdr failed').trim()));
        return;
      }
      resolve(out);
    },
  );
  return promise;
}

/**
 * Run herdr and return the parsed `result` of its JSON envelope.
 * Falls back to the parsed object, or `{ text }` for non-JSON stdout.
 */
export async function runHerdr(args: string[], timeoutMs?: number): Promise<unknown> {
  const stdout = await runHerdrText(args, timeoutMs);
  const envelope = parseEnvelope(stdout);
  if (!envelope) return { text: stdout.trim() };
  if (envelope.error) {
    throw new HerdrError(
      envelope.error.code || 'herdr_error',
      envelope.error.message || `herdr ${args.join(' ')} failed`,
    );
  }
  if ('result' in envelope) return envelope.result;
  return envelope;
}

/** Run an arbitrary binary (no shell) and return raw stdout.
 * Throws HerdrError with code 'binary_failed' or 'binary_timeout'. */
export function runBinaryText(bin: string, args: string[], timeoutMs = 30000): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  execFile(
    bin,
    args,
    { timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024 },
    (err, stdout, stderr) => {
      if (!err) {
        resolve(String(stdout ?? ''));
        return;
      }
      const timedOut = err.killed === true || err.code === 'ETIMEDOUT';
      const code = timedOut ? 'binary_timeout' : 'binary_failed';
      const message = String(stderr || err.message || `${bin} failed`).trim();
      reject(new HerdrError(code, message));
    },
  );
  return promise;
}

/** Spawn `herdr server` detached so it outlives this process. Best effort. */
export function spawnHerdrServer(): void {
  try {
    const child = spawn(herdrBin(), ['server'], { detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
  } catch {
    // Polling in ensureHerdrServer surfaces the real error.
  }
}
