// Commands the host runs, always as an argument list (never a shell line), with their exit code and combined output.
export interface Ran {
  code: number;
  out: string; // stdout then stderr, trimmed
}

export interface RunOptions {
  timeoutMs?: number;
  stdin?: string;
  env?: Record<string, string>;
  cwd?: string;
  onLine?: (line: string) => void; // each line of stdout as it comes
  signal?: AbortSignal; // a cancelled job: the command is killed
}

const STOP_WAIT_MS = 5_000; // how long a cancelled command gets to exit after SIGTERM, and again after SIGKILL

const exitsWithin = async (exited: Promise<number>, ms: number): Promise<boolean> =>
  Promise.race([exited.then(() => true), Bun.sleep(ms).then(() => false)]);

// stdout's text, handing each finished line to `onLine` on the way.
async function lines(stream: ReadableStream<Uint8Array>, onLine: (line: string) => void): Promise<string> {
  const decoder = new TextDecoder();
  let all = '';
  let partial = '';
  for await (const chunk of stream) {
    const text = decoder.decode(chunk, { stream: true });
    all += text;
    const parts = (partial + text).split('\n');
    partial = parts.pop() ?? '';
    for (const line of parts) onLine(line);
  }
  const rest = decoder.decode();
  all += rest;
  if (partial + rest) onLine(partial + rest);
  return all;
}

export type Run = (cmd: readonly string[], opts?: RunOptions) => Promise<Ran>;

export const run: Run = async (cmd, opts = {}) => {
  let proc: Bun.Subprocess<'pipe' | 'ignore', 'pipe', 'pipe'>;
  try {
    proc = Bun.spawn([...cmd], {
      stdin: opts.stdin === undefined ? 'ignore' : 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
      ...(opts.env ? { env: { ...process.env, ...opts.env } } : {}),
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
    });
  } catch (error) {
    return { code: 1, out: `${(error as Error).name}: ${(error as Error).message}` };
  }
  if (opts.stdin !== undefined && proc.stdin && typeof proc.stdin !== 'number') {
    await proc.stdin.write(opts.stdin);
    await proc.stdin.end();
  }
  const limit = opts.timeoutMs ?? 120_000;
  const reader = opts.onLine ? lines(proc.stdout, opts.onLine) : new Response(proc.stdout).text();
  const reading = Promise.all([reader, new Response(proc.stderr).text(), proc.exited]);
  let timer: Timer | undefined;
  // on a timeout the command is killed and not waited for further: a child it left behind may hold its output open
  const timedOut = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => {
      proc.kill('SIGKILL');
      resolve('timeout');
    }, limit);
  });
  let onAbort = (): void => undefined;
  const cancelled = new Promise<'cancelled'>((resolve) => {
    onAbort = () => {
      proc.kill('SIGTERM');
      resolve('cancelled');
    };
    if (opts.signal?.aborted) onAbort();
    else opts.signal?.addEventListener('abort', onAbort, { once: true });
  });
  const got = await Promise.race([reading, timedOut, cancelled]);
  clearTimeout(timer);
  opts.signal?.removeEventListener('abort', onAbort);
  if (got === 'timeout') return { code: 1, out: `TimeoutExpired: ${cmd.join(' ')} took over ${limit / 1000} s` };
  if (got === 'cancelled') {
    if (await exitsWithin(proc.exited, STOP_WAIT_MS))
      return { code: 1, out: `Cancelled: ${cmd.join(' ')} was stopped` };
    proc.kill('SIGKILL');
    const killed = await exitsWithin(proc.exited, STOP_WAIT_MS);
    const end = killed ? 'was killed' : 'was sent SIGKILL and has not exited yet';
    return { code: 1, out: `Cancelled: ${cmd.join(' ')} ignored SIGTERM for ${STOP_WAIT_MS / 1000} s and ${end}` };
  }
  const [stdout, stderr, code] = got;
  return { code, out: (stdout + stderr).trim() };
};

export async function unitActive(runner: Run, unit: string): Promise<boolean> {
  return (await runner(['systemctl', 'is-active', unit])).out === 'active';
}

export async function startUnit(runner: Run, unit: string): Promise<Ran> {
  await runner(['systemctl', 'reset-failed', unit]);
  return runner(['systemctl', 'start', '--no-block', unit]);
}
