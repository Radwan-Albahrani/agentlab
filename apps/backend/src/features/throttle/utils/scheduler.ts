// Which queued heavy jobs may start now; with nothing running, the next job always starts.
import type { HoldReason } from '@agentlab/platform/requests/spool';
import {
  ADMIT_GAP_MS,
  AGENT_HEADROOM_MB,
  IDLE_CORES,
  LIGHT_MB,
  MEMORY_PRESSURE_MAX,
  OTHERS_TURN_MS,
  POOL_HEADROOM_MB,
  SETTLE_MS,
} from './settings.ts';

export interface ThrottleJob {
  agent: string;
  id: string;
  signature: string;
  tool: string;
  label: string;
  created: number; // epoch ms
  seen: number; // epoch ms
  admitted: boolean;
  rssMb: number;
  estimateMb: number;
  known: boolean; // a measured peak exists for this signature, or its tool never reports one
  quick: boolean; // most of its last runs took seconds
  usualMs: number; // how long it usually runs
  review?: boolean; // asked for by a review's chat
  heldBy?: HoldReason; // set by toAdmit on a job it leaves waiting
  cores: number; // the processors it is expected to keep busy
  nowCores: number; // and keeps busy now
  ranMs: number; // how long it has run
  jobCores?: number | undefined; // the cores its agent's jobs run on; unknown: cores hold nothing
}

export type MemoryUse = [used: number, limit: number]; // MB

function stillToUse(jobs: Iterable<ThrottleJob>): number {
  let sum = 0;
  for (const j of jobs) sum += Math.max(0, j.estimateMb - j.rssMb);
  return sum;
}

function freeRoom(
  running: ThrottleJob[],
  pool: MemoryUse,
  agents: ReadonlyMap<string, MemoryUse | undefined>,
): Map<string, number> {
  const free = new Map<string, number>([['pool', pool[1] - POOL_HEADROOM_MB - pool[0] - stillToUse(running)]]);
  for (const [agent, usage] of agents) {
    if (usage)
      free.set(agent, usage[1] - AGENT_HEADROOM_MB - usage[0] - stillToUse(running.filter((j) => j.agent === agent)));
  }
  return free;
}

// The job cores its agent has free: less what the agent keeps busy now (`used`: running jobs, dev servers, browsers)
// and what those that just started are still expected to take. A dev server runs for hours on next to nothing, so an
// older job reserves nothing.
function freeCores(job: ThrottleJob, used: number, running: ThrottleJob[]): number {
  let still = 0;
  for (const j of running) {
    if (j.agent === job.agent && j.ranMs < SETTLE_MS) still += Math.max(0, j.cores - j.nowCores);
  }
  return (job.jobCores ?? Infinity) - used - still;
}

// The least-loaded agent's oldest job first, round by round.
function fairOrder(queued: ThrottleJob[], running: ThrottleJob[]): ThrottleJob[] {
  const load = new Map<string, number>();
  for (const j of running) load.set(j.agent, (load.get(j.agent) ?? 0) + 1);
  const waiting = [...queued].sort((a, b) => a.created - b.created);
  const order: ThrottleJob[] = [];
  while (waiting.length) {
    let best = 0;
    for (let i = 1; i < waiting.length; i++) {
      const [a, b] = [waiting[i], waiting[best]];
      if (!a || !b) continue;
      const [la, lb] = [load.get(a.agent) ?? 0, load.get(b.agent) ?? 0];
      if (la < lb || (la === lb && a.created < b.created)) best = i;
    }
    const [next] = waiting.splice(best, 1);
    if (!next) break;
    order.push(next);
    load.set(next.agent, (load.get(next.agent) ?? 0) + 1);
  }
  return order;
}

// Reviews' jobs first, with those of other chats that have waited OTHERS_TURN_MS, then the rest.
function reviewsFirst(queued: ThrottleJob[], running: ThrottleJob[], now: number): ThrottleJob[] {
  const due = (job: ThrottleJob): boolean => job.review === true || now - job.created >= OTHERS_TURN_MS;
  const first = fairOrder(queued.filter(due), running);
  const rest = queued.filter((job) => !due(job));
  return [...first, ...fairOrder(rest, [...running, ...first])];
}

// A job known to need little memory, or only seconds: it waits for memory alone, not for the gap between starts, the
// processors or the disk.
export const isLight = (job: ThrottleJob): boolean => job.known && (job.quick || job.estimateMb <= LIGHT_MB);

// A job waits for cores no longer than it usually runs: sharing them costs it less than waiting on.
const sharesCores = (job: ThrottleJob, now: number): boolean => now - job.created >= job.usualMs;

// A running job others give way to: neither light nor an open dev server.
const isBusy = (job: ThrottleJob): boolean => !isLight(job) && (job.ranMs < SETTLE_MS || job.nowCores >= IDLE_CORES);

export interface Pressure {
  memory: number;
  io: number;
  cpu: number;
}

// pool: [used, limit] MB; agents: {agent: [used, limit], or undefined while it isn't running}; the jobs to start now.
export function toAdmit(
  jobs: ThrottleJob[],
  pool: MemoryUse,
  agents: ReadonlyMap<string, MemoryUse | undefined>,
  pressure: Pressure,
  max: { io: number; cpu: number },
  sinceLastStartMs: number,
  now = Date.now(),
  busy: ReadonlyMap<string, number | undefined> = new Map(), // the cores each agent keeps busy now
): ThrottleJob[] {
  const running = jobs.filter((j) => j.admitted);
  const queued = jobs.filter((j) => !j.admitted);
  // Pressure holds a job only while a busy one it gives way to runs: any chat's, or for a review's only another
  // review's, so a review never waits for pressure other chats cause. An open dev server never ends, so nobody waits for it.
  const waitsFor = (job: ThrottleJob): ThrottleJob[] => (job.review ? running.filter((j) => j.review) : running);
  const tooSoon = running.length > 0 && sinceLastStartMs < ADMIT_GAP_MS;
  const free = freeRoom(running, pool, agents);
  const measuring = new Set(running.filter((j) => !j.known).map((j) => j.signature));
  const heldAgents = new Set<string>();
  const fullAgents = new Set<string>(); // out of cores: their heavy jobs wait, light ones pass
  const admitted: ThrottleJob[] = [];
  let blocked: HoldReason | undefined; // holds the whole queue from here on
  for (const job of reviewsFirst(queued, running, now)) {
    if (pressure.io > max.io && !isLight(job) && waitsFor(job).some(isBusy)) {
      job.heldBy = 'disk pressure';
      continue;
    }
    if (blocked) {
      job.heldBy = blocked;
      continue;
    }
    if (heldAgents.has(job.agent)) {
      job.heldBy = 'agent memory';
      continue;
    }
    if (fullAgents.has(job.agent) && !isLight(job) && !sharesCores(job, now)) {
      job.heldBy = 'free processor cores';
      continue;
    }
    // only while a heavy job runs, so work always moves; light jobs pass
    if (pressure.cpu > max.cpu && !isLight(job) && waitsFor(job).some(isBusy)) {
      job.heldBy = 'processor pressure';
      continue;
    }
    if (tooSoon && !isLight(job)) {
      job.heldBy = 'the gap between starts';
      continue;
    }
    if (!job.known && measuring.has(job.signature)) {
      job.heldBy = 'a first run of the same command';
      continue;
    }
    const idle = !running.length && !admitted.length;
    if (admitted.length)
      blocked = 'its turn'; // one start at a time; the next waits out ADMIT_GAP_MS
    else if (running.some(isBusy) && pressure.memory > MEMORY_PRESSURE_MAX) blocked = 'memory pressure';
    else if (!idle && job.estimateMb > (free.get('pool') ?? 0)) blocked = 'pool memory';
    if (blocked) {
      job.heldBy = blocked;
      continue;
    }
    if (!idle && job.estimateMb > (free.get(job.agent) ?? 0)) {
      heldAgents.add(job.agent);
      job.heldBy = 'agent memory';
      continue;
    }
    // like pressure, only while a heavy job it gives way to runs, here in the same agent
    if (
      !isLight(job) &&
      !sharesCores(job, now) &&
      waitsFor(job).some((j) => j.agent === job.agent && isBusy(j)) &&
      job.cores > freeCores(job, busy.get(job.agent) ?? 0, running)
    ) {
      fullAgents.add(job.agent);
      job.heldBy = 'free processor cores';
      continue;
    }
    admitted.push(job);
    free.set('pool', (free.get('pool') ?? 0) - job.estimateMb);
    free.set(job.agent, (free.get(job.agent) ?? 0) - job.estimateMb);
    if (!job.known) measuring.add(job.signature);
  }
  return admitted;
}
