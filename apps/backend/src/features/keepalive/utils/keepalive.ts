// Keeping each signed-in account's usage window running: the switch, one job per account on the agent's queue, and
// the step each job runs. Everything here asks `Deps` for the provider, its sign-in, its reset time and the call, so
// no provider is named: what differs between them is data (plan.ts).
import type { Job, Queue } from 'bullmq';
import type { KeepalivePing, KeepaliveProvider, KeepaliveView } from '@agentlab/core/keepalive';
import { nextTry, add } from '@agentlab/platform/queue';
import { errorText } from '@agentlab/platform/utils/text';
import { readSettings, writeSetting } from '@/features/agent-settings/index.ts';
import { usagePing, type PingData } from './ping-job.ts';
import {
  backoffMs,
  farAheadMs,
  nextPing,
  PING_PROMPT,
  restUntil,
  rollingOf,
  SIGNED_OUT_LOOK_MS,
  UNKNOWN,
  type Usage,
} from './plan.ts';

export const SETTING = 'usage_keepalive';

// The switch (the agent's settings.json): off unless the owner turned it on.
export const isOn = (file: string): boolean => readSettings(file)[SETTING] === true;
export const turn = (file: string, on: boolean): void => {
  writeSetting(file, SETTING, on);
};

// A provider instance (one account of it when the agent's pool holds several) and the quick tier's model and effort level
// it is pinged on.
export interface Provider {
  instance: string;
  account: string; // the pool's account; '' for the provider's own sign-in
  driver: string;
  model: string;
  level: string | undefined;
}

export interface Deps {
  now(): number; // epoch ms
  enabled(): boolean;
  save(on: boolean): void; // the switch kept
  // the instances T3 lists that can be pinged, each on its quick tier: one per account for a pooled provider
  providers(): Promise<Provider[]>;
  signedIn(provider: Provider): Promise<boolean>;
  usage(provider: Provider): Promise<Usage>; // its windows now, from the pool's usage data
  call(provider: Provider, prompt: string): Promise<{ ok: boolean; text: string }>;
  warn(message: string): void;
}

// An account by a hash of its name: a job's id is kept in more places than its data is.
export const jobId = (instance: string, account = ''): string =>
  `usage-ping-${instance.replaceAll(':', '_')}${account && `-${Bun.hash(account).toString(36)}`}`;

const REASON_MAX = 200;

// One ping of one account: its result and when the next one runs (epoch ms; null: this job ends, the switch is off or
// the account is gone). One whose window runs, or whose week is used up, isn't pinged: it is looked at again when that
// ends. One not signed in is looked at again later; a failed ping tries again after a backoff
// that doubles to an hour, never at once.
export async function step(deps: Deps, data: PingData): Promise<{ data: PingData; next: number | null }> {
  if (!deps.enabled()) return { data, next: null };
  const provider = (await deps.providers()).find((p) => p.instance === data.instance && p.account === data.account);
  if (!provider) return { data, next: null };
  const now = deps.now();
  if (!(await deps.signedIn(provider))) return { data, next: now + SIGNED_OUT_LOOK_MS };
  const { windowMs } = rollingOf(provider.driver);
  const usage = () => deps.usage(provider).catch(() => UNKNOWN);
  const rest = restUntil(now, await usage(), windowMs);
  if (rest !== null) return { data: { ...data, tries: 0 }, next: rest };
  let ping: KeepalivePing;
  try {
    const answer = await deps.call(provider, PING_PROMPT);
    ping = { at: now, ok: answer.ok, reason: answer.ok ? null : answer.text.trim().slice(-REASON_MAX) || 'No answer' };
  } catch (error) {
    ping = { at: now, ok: false, reason: errorText(error).slice(0, REASON_MAX) };
  }
  if (!ping.ok) {
    const tries = data.tries + 1;
    deps.warn(`usage ping of ${data.instance} failed (try ${tries}): ${ping.reason ?? ''}`);
    return { data: { ...data, last: ping, tries }, next: now + backoffMs(tries) };
  }
  const next = nextPing(now, (await usage()).runsUntil, windowMs);
  return { data: { ...data, last: ping, tries: 0 }, next };
}

const OPEN = new Set(['delayed', 'waiting', 'active', 'prioritized', 'waiting-children']);

// A delayed job whose next try is further ahead than any window can be: it is put back to ping now.
async function farAhead(queue: Queue, job: Job, now: number): Promise<boolean> {
  if ((await job.getState()) !== 'delayed') return false;
  const at = await nextTry(queue, String(job.id));
  return at !== null && at > now + farAheadMs();
}

// The jobs in step with the switch: on, each pingable account has exactly one job (its id says so, so a redeploy or
// a second reconcile adds none) and a new one pings at once; off, every job is removed.
export async function reconcile(queue: Queue, deps: Deps): Promise<void> {
  if (!deps.enabled()) {
    for (const job of await queue.getJobs()) {
      if (job.name === usagePing.name) await job.remove().catch(() => undefined); // a running one ends itself
    }
    return;
  }
  for (const provider of await deps.providers()) {
    const { instance, account } = provider;
    const id = jobId(instance, account);
    const job = await queue.getJob(id);
    if (job && OPEN.has(await job.getState()) && !(await farAhead(queue, job, deps.now()))) continue;
    if (job) await job.remove().catch(() => undefined);
    await add(queue, usagePing, { instance, account }, { jobId: id });
  }
}

// What the hub shows: the switch, and each account with its last ping and when the next runs (from its job).
export async function view(queue: Queue, deps: Deps): Promise<KeepaliveView> {
  const enabled = deps.enabled();
  const providers: KeepaliveProvider[] = [];
  for (const p of await deps.providers()) {
    const id = jobId(p.instance, p.account);
    const job = enabled ? await queue.getJob(id) : undefined;
    const state = job ? await job.getState() : '';
    const data = job ? (job.data as PingData) : undefined;
    const next = state === 'delayed' ? await nextTry(queue, id) : state === 'waiting' ? deps.now() : null;
    providers.push({
      instance: p.instance,
      driver: p.driver,
      account: p.account,
      model: p.model,
      last: data?.last ?? null,
      next,
      signedIn: await deps.signedIn(p),
      tries: data?.tries ?? 0,
      ...(await deps.usage(p)),
    });
  }
  return { enabled, providers };
}
