// Commands the host runs, always as an argument list (never a shell line), with their exit code and combined output.
import { runProgram, type RunOptions as ProgramOptions } from '@agentlab/platform/utils/process';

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

const STOP_WAIT_S = 5; // how long a cancelled command gets to exit after SIGTERM, and again after SIGKILL

export type Run = (cmd: readonly string[], opts?: RunOptions) => Promise<Ran>;

export const run: Run = async (cmd, opts = {}) => {
  const limit = opts.timeoutMs ?? 120_000;
  const options: ProgramOptions = { ...opts, timeoutMs: limit };
  if (opts.env) options.env = { ...process.env, ...opts.env };
  const got = await runProgram(cmd, options);
  const line = cmd.join(' ');
  if (got.timedOut) return { code: 1, out: `TimeoutExpired: ${line} took over ${limit / 1000} s` };
  if (got.aborted === 'stopped') return { code: 1, out: `Cancelled: ${line} was stopped` };
  if (got.aborted) {
    const end = got.aborted === 'killed' ? 'was killed' : 'was sent SIGKILL and has not exited yet';
    return { code: 1, out: `Cancelled: ${line} ignored SIGTERM for ${STOP_WAIT_S} s and ${end}` };
  }
  return { code: got.code, out: got.out };
};

export async function unitActive(runner: Run, unit: string): Promise<boolean> {
  return (await runner(['systemctl', 'is-active', unit])).out === 'active';
}

export async function startUnit(runner: Run, unit: string): Promise<Ran> {
  await runner(['systemctl', 'reset-failed', unit]);
  return runner(['systemctl', 'start', '--no-block', unit]);
}
