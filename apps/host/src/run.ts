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
  const reading = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  let timer: Timer | undefined;
  // on a timeout the command is killed and not waited for further: a child it left behind may hold its output open
  const timedOut = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => {
      proc.kill('SIGKILL');
      resolve('timeout');
    }, limit);
  });
  const got = await Promise.race([reading, timedOut]);
  clearTimeout(timer);
  if (got === 'timeout') return { code: 1, out: `TimeoutExpired: ${cmd.join(' ')} took over ${limit / 1000} s` };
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
