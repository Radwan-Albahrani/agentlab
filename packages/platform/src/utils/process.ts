// The one way to run a program: its argument list (never a shell line), its exit code and its output, with a timeout,
// an abort signal, stdin and a reader for each line. Apps wrap it only to put the result in their own error type.
import { errorText } from './text.ts';

export const TIMED_OUT = 124; // the code of a command that ran past its timeout (as timeout(1) says it)
export const MISSING = 127; // the code of a program that could not be started (as a shell says it)
const STOP_WAIT_MS = 5_000; // how long an aborted command gets to exit after SIGTERM, and again after SIGKILL

export interface RunOptions {
  timeoutMs?: number; // default 120 s
  stdin?: string;
  cwd?: string;
  env?: Record<string, string | undefined>; // the whole environment of the program; none: this process's own
  onLine?: (line: string) => void; // each line of stdout as it comes
  onStderrLine?: (line: string) => void; // each line of stderr as it comes
  signal?: AbortSignal; // aborted: the command is stopped (SIGTERM, then SIGKILL)
  group?: boolean; // its own process group, so a timeout kills what it started too
}

export type Ending = 'stopped' | 'killed' | 'stuck';

export interface Ran {
  code: number; // TIMED_OUT, MISSING, or what the program exited with (1 when a signal ended it)
  stdout: string;
  stderr: string;
  out: string; // stdout then stderr, trimmed; the reason when the program could not start
  timedOut: boolean;
  missing: boolean; // the program could not be started
  aborted: Ending | undefined; // an abort: it exited on SIGTERM, only on SIGKILL, or not at all
}

const exitsWithin = async (exited: Promise<number>, ms: number): Promise<boolean> =>
  Promise.race([exited.then(() => true), Bun.sleep(ms).then(() => false)]);

// A stream's whole text, each finished line of it handed to `onLine` on the way.
async function read(stream: ReadableStream<Uint8Array>, onLine?: (line: string) => void): Promise<string> {
  if (!onLine) return new Response(stream).text();
  const decoder = new TextDecoder();
  let all = '';
  let partial = '';
  for await (const chunk of stream) {
    const text = decoder.decode(chunk, { stream: true });
    all += text;
    const lines = (partial + text).split('\n');
    partial = lines.pop() ?? '';
    for (const line of lines) onLine(line);
  }
  const rest = decoder.decode();
  all += rest;
  if (partial + rest) onLine(partial + rest);
  return all;
}

const ended = (code: number, stdout: string, stderr: string, flags: Partial<Ran> = {}): Ran => ({
  code,
  stdout,
  stderr,
  out: (stdout + stderr).trim(),
  timedOut: false,
  missing: false,
  aborted: undefined,
  ...flags,
});

function kill(proc: Bun.Subprocess, signal: 'SIGTERM' | 'SIGKILL', group: boolean): void {
  try {
    if (group) process.kill(-proc.pid, signal);
    else proc.kill(signal);
  } catch {
    proc.kill(signal); // the group is gone already
  }
}

const start = (argv: readonly string[], opts: RunOptions) =>
  Bun.spawn([...argv], {
    stdin: opts.stdin === undefined ? 'ignore' : new TextEncoder().encode(opts.stdin),
    stdout: 'pipe',
    stderr: 'pipe',
    ...(opts.env ? { env: opts.env } : {}),
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
    ...(opts.group ? { detached: true } : {}),
  });

export async function runProgram(argv: readonly string[], opts: RunOptions = {}): Promise<Ran> {
  const group = opts.group ?? false;
  let proc: ReturnType<typeof start>;
  try {
    proc = start(argv, opts);
  } catch (error) {
    const why = errorText(error);
    return ended(MISSING, '', why, { out: why, missing: true });
  }
  const limit = opts.timeoutMs ?? 120_000;
  const reading = Promise.all([read(proc.stdout, opts.onLine), read(proc.stderr, opts.onStderrLine), proc.exited]);
  let timer: Timer | undefined;
  // on a timeout the command is killed and not waited for further: a child it left behind may hold its output open
  const timedOut = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => {
      kill(proc, 'SIGKILL', group);
      resolve('timeout');
    }, limit);
  });
  let onAbort = (): void => undefined;
  const aborted = new Promise<'aborted'>((resolve) => {
    onAbort = () => {
      kill(proc, 'SIGTERM', group);
      resolve('aborted');
    };
    if (opts.signal?.aborted) onAbort();
    else opts.signal?.addEventListener('abort', onAbort, { once: true });
  });
  const got = await Promise.race([reading, timedOut, aborted]);
  clearTimeout(timer);
  opts.signal?.removeEventListener('abort', onAbort);
  if (got === 'timeout') return ended(TIMED_OUT, '', '', { timedOut: true });
  if (got === 'aborted') {
    if (await exitsWithin(proc.exited, STOP_WAIT_MS)) return ended(1, '', '', { aborted: 'stopped' });
    kill(proc, 'SIGKILL', group);
    const dead = await exitsWithin(proc.exited, STOP_WAIT_MS);
    return ended(1, '', '', { aborted: dead ? 'killed' : 'stuck' });
  }
  const [stdout, stderr, code] = got;
  return ended(code, stdout, stderr);
}
