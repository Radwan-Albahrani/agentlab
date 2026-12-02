// How the TypeScript build of a part starts: its entry run by this same Bun from the workspace sources.
import { join } from 'node:path';
import { WORKSPACE } from './env.ts';
import type { AgentctlOptions } from './python.ts';
import type { CommandResult, Ready, Service } from './process.ts';
import { runCommand, startService } from './process.ts';

export interface TsOptions {
  entry: string; // workspace-relative, e.g. apps/gate/src/main.ts
  args?: string[];
  env?: Record<string, string>;
  port?: number; // ready once http://127.0.0.1:<port>/ answers (or give `ready`)
  ready?: Ready;
  timeoutMs?: number;
}

export function tsService(name: string, opts: TsOptions): Promise<Service> {
  const ready = opts.ready ?? (opts.port ? { url: `http://127.0.0.1:${opts.port}/` } : undefined);
  if (!ready) throw new Error(`ts ${name}: give a port or a ready check`);
  return startService({
    name: `ts ${name}`,
    cmd: [process.execPath, join(WORKSPACE, opts.entry), ...(opts.args ?? [])],
    cwd: WORKSPACE,
    env: opts.env ?? {},
    ready,
    ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
  });
}

// agentctl's TS build with these arguments, the same inputs as pythonAgentctl.
export function tsAgentctl(args: readonly string[], opts: AgentctlOptions = {}): Promise<CommandResult> {
  const { config, env, ...rest } = opts;
  return runCommand({
    ...rest,
    cmd: [process.execPath, join(WORKSPACE, 'apps', 'agentctl', 'src', 'main.ts'), ...args],
    env: { ...(config ? { AGENTLAB_CONFIG: config } : {}), ...env },
  });
}
