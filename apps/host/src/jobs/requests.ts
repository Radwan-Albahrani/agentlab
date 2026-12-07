// An agent's companion, channel or public-route request as a job: agentctl for what changes the cluster (create, remove, channels),
// Docker for restart, stop and start. agentctl's answer, yes or no, is the agent's answer; a run that never got one is
// tried again, and the agent hears of the last failure too.
import { join } from 'node:path';
import { isChannelRequest, isPublicRequest, type ChannelRequest, type Request } from '@agentlab/requests';
import type { Job } from 'bullmq';
import type { Host } from '../context.ts';
import { answerAgent, channelRefusal, companionsOf, shownOf, type Answer } from '../watch/agent-requests.ts';
import { performPublic } from '../watch/expose.ts';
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

// A companion with no bot yet gets one (its container and checkout) before it goes on its first channel: agentctl's no,
// or null once it has one.
async function botFor(host: Host, job: Job, agent: string, name: string, shown: string): Promise<Answer | null> {
  if (companionsOf(host.cluster(), agent).has(name)) return null;
  const displayName = shown || name.replaceAll('-', ' ').replace(/\b\w/g, (c) => c.toUpperCase());
  const [ok, message] = await agentctl(host, job, ['companion', 'create', agent, name, '--display-name', displayName]);
  return ok ? null : [false, message];
}

// A channel request: agentctl changes the owner's channels (checked at intake, and again here: the cluster may have
// changed since), or asks their channels service to pause, resume or reconnect one.
async function performChannel(host: Host, job: Job, agent: string, request: ChannelRequest): Promise<Answer> {
  const why = channelRefusal(host.cluster(), agent, request);
  if (why) return [false, why];
  const id = request.channel;
  switch (request.action) {
    case 'channel-create':
      return agentctl(host, job, [
        'channel',
        'add',
        id,
        '--app',
        request.app,
        '--owner',
        agent,
        '--label',
        request.label,
      ]);
    case 'channel-remove':
      return agentctl(host, job, ['channel', 'remove', id]);
    case 'channel-attach': {
      const made = await botFor(host, job, agent, request.companion, request.name);
      if (made) return made;
      return agentctl(host, job, [
        'channel',
        'attach',
        id,
        request.companion,
        ...(request.name ? ['--name', request.name] : []),
        ...(request.default ? ['--default'] : []),
        ...request.triggers.flatMap((t) => ['--trigger', t]),
        ...request.access.flatMap((a) => ['--access', a]),
      ]);
    }
    case 'channel-detach':
      return agentctl(host, job, ['channel', 'detach', id, request.companion]);
    case 'channel-pause':
    case 'channel-resume':
    case 'channel-restart':
      return agentctl(host, job, ['channel', request.action.slice('channel-'.length), id]);
    case 'channel-move': {
      const made = await botFor(host, job, agent, request.companion, '');
      if (made) return made;
      return agentctl(host, job, ['channel', 'move', id, request.companion]);
    }
    case 'channel-rename':
      return agentctl(host, job, ['channel', 'rename', id, request.label]);
    case 'channel-secret':
    case 'channel-list':
    case 'channel-people':
    case 'channel-link':
      throw new Error(`${request.action} is answered at intake, never as a job`);
  }
}

export async function perform(host: Host, job: Job, agent: string, request: Request): Promise<Answer> {
  if (isPublicRequest(request)) return performPublic(host, agent, request);
  if (isChannelRequest(request)) return performChannel(host, job, agent, request);
  const name = request.companion;
  if (request.action !== 'create' && !companionsOf(host.cluster(), agent).has(name)) {
    return [false, `${name} is not one of your companions`];
  }
  switch (request.action) {
    case 'create':
      return agentctl(host, job, ['companion', 'create', agent, name, '--display-name', request.displayName]);
    case 'remove':
      return agentctl(host, job, ['companion', 'remove', agent, name]);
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
  const shown = shownOf(request);
  let answer: Answer;
  try {
    answer = await perform(host, job, agent, request);
  } catch (error) {
    if (job.attemptsMade + 1 >= (job.opts.attempts ?? 1)) {
      const failed: Answer = [false, `${request.action} failed: ${(error as Error).message.slice(0, 300)}`];
      answerAgent(host, agent, home, shown, failed, legacy);
    }
    throw error;
  }
  // a results folder the agent broke never makes the done work run again
  answerAgent(host, agent, home, shown, answer, legacy);
  return answer;
}
