// Build runs are jobs of the host's queue but their agent's owner's: listed and cancelled among that agent's jobs, so
// they stay in view while the agent restarts.
import type { Client } from '@agentlab/core';
import { BUILDS_QUEUE } from '@agentlab/core/build-runs';
import type { jobs, JobView } from '@agentlab/core/jobs';
import { Refusal } from '@/core/answer.ts';

type JobsApi = Client<typeof jobs>;

const ALLOWED = new Set(['cancel', 'dismiss']); // the rest would restart a build whose request is gone

export const isBuildRun = (queue: string): boolean => queue === BUILDS_QUEUE;

// The host's own jobs, as an admin has them: no build runs, which are not theirs to see unless the agent is.
export function withoutBuildRuns(host: JobsApi): JobsApi {
  const refuse = (ref: { queue: string }): void => {
    if (isBuildRun(ref.queue)) throw new Refusal('That is not yours to see.');
  };
  return {
    list: async (input) => ({ jobs: (await host.list(input)).jobs.filter((j) => !isBuildRun(j.queue)) }),
    get: async (input) => {
      refuse(input);
      return host.get(input);
    },
    queues: async (input) => {
      const got = await host.queues(input);
      return { ...got, queues: got.queues.filter((q) => !isBuildRun(q.name)) };
    },
    act: async (input) => {
      refuse(input);
      return host.act(input);
    },
    bulk: async (input) => {
      input.jobs.forEach(refuse);
      return host.bulk(input);
    },
    queue: async (input) => {
      refuse(input);
      return host.queue(input);
    },
    schedule: (input) => host.schedule(input),
    retry: async (input) => {
      refuse(input);
      return host.retry(input);
    },
    dismiss: async (input) => {
      refuse(input);
      return host.dismiss(input);
    },
  };
}

export function withBuildRuns(own: JobsApi, host: JobsApi, agent: string): JobsApi {
  const theirs = (ref: { queue: string; id: string }): boolean =>
    isBuildRun(ref.queue) && ref.id.startsWith(`${agent}~`);
  const at = (ref: { queue: string; id: string }): JobsApi => {
    if (!isBuildRun(ref.queue)) return own;
    if (!theirs(ref)) throw new Refusal('That is not yours to see.');
    return host;
  };
  const only = (j: JobView): JobView => {
    const actions = (j.actions ?? []).filter((a) => ALLOWED.has(a));
    const waits = typeof j.progress === 'object' ? j.progress?.['waits'] : undefined;
    // active to the queue, but still waiting for its turn
    if (j.state !== 'active' || typeof waits !== 'string') return { ...j, actions };
    return { ...j, actions, state: 'waiting', why: waits };
  };
  const allow = (action: string): void => {
    if (!ALLOWED.has(action)) throw new Refusal('A build run can only be cancelled.');
  };
  return {
    list: async (input) => {
      const [mine, built] = await Promise.allSettled([own.list(input), host.list({ ...input, queue: BUILDS_QUEUE })]);
      const runs = built.status === 'fulfilled' ? built.value.jobs.filter(theirs).map(only) : [];
      if (mine.status === 'rejected' && !runs.length) throw mine.reason;
      return { jobs: [...(mine.status === 'fulfilled' ? mine.value.jobs : []), ...runs] };
    },
    get: async (input) => {
      const got = await at(input).get(input);
      return isBuildRun(input.queue) ? { ...got, job: only(got.job) } : got;
    },
    // an agent that doesn't answer leaves its build runs in view, which `list` decides
    queues: (input) => own.queues(input).catch(() => ({ queues: [], schedules: [] })),
    act: async (input) => {
      if (isBuildRun(input.queue)) allow(input.action);
      return at(input).act(input);
    },
    bulk: async (input) => {
      const runs = input.jobs.filter((r) => isBuildRun(r.queue));
      const rest = input.jobs.filter((r) => !isBuildRun(r.queue));
      if (runs.length) allow(input.action);
      for (const ref of runs) at(ref);
      const [a, b] = await Promise.all([
        rest.length ? own.bulk({ ...input, jobs: rest }) : { results: [] },
        runs.length ? host.bulk({ ...input, jobs: runs }) : { results: [] },
      ]);
      return { results: [...a.results, ...b.results] };
    },
    queue: (input) => own.queue(input),
    schedule: (input) => own.schedule(input),
    retry: async (input) => {
      if (isBuildRun(input.queue)) allow('retry');
      return own.retry(input);
    },
    dismiss: async (input) => at(input).dismiss(input),
  };
}
