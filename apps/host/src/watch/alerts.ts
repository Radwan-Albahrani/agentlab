// The notice the alerts put in an agent's most recently active T3 chat, through T3's own CLI. Only Accounts is meant to
// reach T3: this file stays outside the features, as the host's T3 port, until Accounts' runtime facade takes it over.
import { join } from 'node:path';
import { asHostAgent, inContainer, type Cli, type Exec, type ExecOptions } from '@agentlab/t3';
import { notice } from '@agentlab/t3/host';
import { Effect } from 'effect';
import { HOST_AGENT } from '../features/alerts/index.ts';
import { agentContainer } from '../features/stacks/index.ts';
import { hostAgentFolder } from '../features/storage/index.ts';
import type { Host, Tell } from '../utils/context.ts';
import type { Run } from '../utils/run.ts';

// T3's CLI on the host's runner: stdout and stderr together, a timeout as exit 124.
export function t3Exec(run: Run): (argv: string[], opts?: ExecOptions) => Promise<Exec> {
  return async (argv, opts = {}) => {
    const env = opts.env
      ? Object.fromEntries(Object.entries(opts.env).filter((e): e is [string, string] => e[1] !== undefined))
      : undefined;
    const r = await run(argv, {
      ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
      ...(opts.input === undefined ? {} : { stdin: opts.input }),
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      ...(env ? { env } : {}),
    });
    return { code: r.out.startsWith('TimeoutExpired') ? 124 : r.code, stdout: r.out, stderr: '' };
  };
}

// How to reach an agent's T3 from here and where its T3 home is on the host; undefined while it isn't running.
async function reachOf(host: Host, id: string, exec: Cli['exec']): Promise<{ cli: Cli; home: string } | undefined> {
  if (id === HOST_AGENT) {
    const folder = hostAgentFolder(host);
    if (!folder) return undefined;
    const home = join(folder, 'home');
    // its HOME and PATH, as agentctl runs its T3
    const path = `${home}/.local/bin:${home}/.bun/bin:${folder}/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`;
    return { cli: asHostAgent(home, home, path, exec), home: join(home, '.t3') };
  }
  const agent = host.cluster().agents.find((a) => a.id === id);
  const cid = agent ? await agentContainer(host, id) : undefined;
  return agent && cid
    ? { cli: inContainer(cid, '/workspace', exec), home: join(agent.path, 'home', '.t3') }
    : undefined;
}

// The notice in each agent's most recently active T3 chat; one T3 refused is a line in the activity log.
export async function tellAgents(host: Host, tell: Tell): Promise<void> {
  const exec = t3Exec(host.run);
  for (const id of tell.agents) {
    const reach = await reachOf(host, id, exec);
    if (!reach) continue;
    const why = await Effect.runPromise(
      notice(reach.cli, reach.home, tell.text).pipe(
        Effect.as(''),
        Effect.catch((e) => Effect.succeed(e.why)),
      ),
    );
    if (why) host.events.record('alert', `Could not tell ${id} in T3`, why, false);
  }
}
