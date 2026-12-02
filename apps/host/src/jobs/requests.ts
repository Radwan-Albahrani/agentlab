// An agent's companion request as a job: agentctl for what changes the cluster (create, remove, connect, disconnect),
// Docker for restart, stop and start. agentctl's answer, yes or no, is the agent's answer; a run that never got one is
// tried again, and the agent hears of the last failure too.
import { join } from 'node:path';
import type { Request } from '@agentlab/requests';
import type { Job } from 'bullmq';
import type { Host } from '../context.ts';
import { companionsOf, writeResult, type Answer } from '../watch/agent-requests.ts';
import { agentctlRun, jsonReply } from './units.ts';

// The companion's containers: Docker first (the snapshot may miss a new companion), then the inventory (Coolify's
// uuid-named stacks).
export async function companionContainers(host: Host, name: string): Promise<string[]> {
  const stack = `agentlab-companion-${name}`;
  const { code, out } = await host.run([
    'docker',
    'ps',
    '-a',
    '--filter',
    `label=com.docker.compose.project=${stack}`,
    '--format',
    '{{.Names}}',
  ]);
  const found = code === 0 ? out.split(/\s+/).filter(Boolean) : [];
  if (found.length) return found;
  const snapshot = host.store.load('containers.json') as { items?: { name?: unknown; stack?: unknown }[] } | undefined;
  return (snapshot?.items ?? [])
    .filter((c) => c.stack === stack)
    .flatMap((c) => (typeof c.name === 'string' ? [c.name] : []));
}

async function agentctl(host: Host, job: Job, argv: string[]): Promise<Answer> {
  const ended = await agentctlRun(host, job, ['--json', ...argv]);
  const reply = jsonReply(ended.output);
  if (!reply) throw new Error(ended.output.trim().split('\n').at(-1)?.slice(-300) || `agentctl exited ${ended.code}`);
  return [reply.ok, reply.message];
}

export async function perform(host: Host, job: Job, agent: string, request: Request): Promise<Answer> {
  const name = request.companion;
  if (request.action !== 'create' && !companionsOf(host.cluster(), agent).has(name)) {
    return [false, `${name} is not one of your companions`];
  }
  switch (request.action) {
    case 'create':
      return agentctl(host, job, [
        'companion',
        'create',
        agent,
        name,
        '--display-name',
        request.displayName,
        ...request.apps.flatMap((app) => ['--app', app]),
      ]);
    case 'remove':
      return agentctl(host, job, ['companion', 'remove', agent, name]);
    case 'connect':
    case 'disconnect':
      return agentctl(host, job, ['companion', request.action, agent, name, request.app]);
    case 'restart':
    case 'stop':
    case 'start': {
      const names = await companionContainers(host, name);
      if (!names.length) return [false, `companion ${name} has no container yet`];
      const { code, out } = await host.run(['docker', request.action, ...names], { timeoutMs: 180_000 });
      return code === 0 ? [true, `${request.action} ${name}: done`] : [false, out.slice(-300)];
    }
    case 'secret':
    case 'settings':
      throw new Error(`${request.action} is answered at intake, never as a job`);
  }
}

// The job's whole run: the answer written to the agent and the hub's feed; on the last failed try, that failure.
export async function requestJobRun(
  host: Host,
  job: Job,
  agent: string,
  request: Request,
  legacy?: string,
): Promise<Answer> {
  const home = join(host.cluster().agents.find((a) => a.id === agent)?.path ?? '', 'home');
  const shown = { id: request.id, action: request.action, companion: request.companion };
  let answer: Answer;
  try {
    answer = await perform(host, job, agent, request);
  } catch (error) {
    if (job.attemptsMade + 1 >= (job.opts.attempts ?? 1)) {
      const failed: Answer = [false, `${request.action} failed: ${(error as Error).message.slice(0, 300)}`];
      writeResult(home, shown, failed, legacy);
      host.store.event('companion', `${agent}: ${request.action} ${request.companion}`, failed[1], false);
    }
    throw error;
  }
  writeResult(home, shown, answer, legacy);
  host.store.event('companion', `${agent}: ${request.action} ${request.companion}`, answer[1], answer[0]);
  return answer;
}
