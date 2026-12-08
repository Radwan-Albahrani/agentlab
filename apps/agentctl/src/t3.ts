// @agentlab/t3 from the host: its CLI runs on agentctl's run, and its wide events stay out of agentctl's own output.
import type { Exec, ExecOptions } from '@agentlab/t3';
import { run, TimeoutExpired } from './util.ts';

// T3's CLI on agentctl's run: its output (stdout, then stderr) as stdout, a timeout as exit 124.
export function exec(argv: string[], opts: ExecOptions = {}): Promise<Exec> {
  try {
    const [code, out] = run(argv, {
      check: false,
      timeout: (opts.timeoutMs ?? 600_000) / 1000,
      ...(opts.input === undefined ? {} : { input: opts.input }),
      ...(opts.env ? { env: opts.env } : {}),
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
    });
    return Promise.resolve({ code, stdout: out, stderr: '' });
  } catch (error) {
    if (error instanceof TimeoutExpired) return Promise.resolve({ code: 124, stdout: '', stderr: error.message });
    return Promise.reject(error instanceof Error ? error : new Error(String(error)));
  }
}
