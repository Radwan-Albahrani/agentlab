// Commands the Accounts app runs: the CLIs it signs in and configures (claude, codex, gh, t3, tmux, supervisorctl).
import { runProgram } from '@agentlab/platform/utils/process';

export interface Ran {
  code: number; // 124 when it timed out
  out: string; // stdout and stderr as they came, trimmed
}

export interface Exec {
  code: number;
  stdout: string;
  stderr: string;
}

export interface ExecOptions {
  input?: string;
  cwd?: string;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
}

export interface Shell {
  // a command line in a login shell (the agent's PATH and env), killed with its children on timeout
  run(cmd: string, timeoutMs?: number): Promise<Ran>;
  // a program and its arguments, without a shell
  exec(argv: string[], opts?: ExecOptions): Promise<Exec>;
}

async function spawned(argv: string[], opts: ExecOptions): Promise<Exec> {
  const got = await runProgram(argv, {
    group: true, // its own process group, so a timeout kills what it started too
    timeoutMs: opts.timeoutMs ?? 20_000,
    ...(opts.input === undefined ? {} : { stdin: opts.input }),
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
    ...(opts.env ? { env: opts.env } : {}),
  });
  return { code: got.code, stdout: got.stdout, stderr: got.stderr };
}

export const realShell: Shell = {
  async run(cmd, timeoutMs = 20_000) {
    const done = await spawned(['bash', '-lc', `exec 2>&1\n${cmd}`], { timeoutMs });
    return { code: done.code, out: done.code === 124 ? '' : done.stdout.trim() };
  },
  exec: (argv, opts = {}) => spawned(argv, opts),
};

export function shQuote(s: string): string {
  return `'${s.replaceAll("'", "'\\''")}'`;
}
