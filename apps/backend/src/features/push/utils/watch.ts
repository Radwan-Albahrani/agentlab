// What the phone-ping loop judges (watcher.service.ts): from what an agent's chats did, which finished or asked for
// something, and the ping each one is. The loop senses; a ping it decides on is a `bark` job in the hub's queue.
import type { Watched, WorkerRun } from '@agentlab/core/runtime';
import { MINUTE_MS, SECOND_MS, epochMs } from '@agentlab/platform/utils/time';
import type { T3ActivityApi } from '@/features/chats/index.ts';
import { endsWithQuestion, firstSentence, lastQuestion, plain, short } from '@/core/utils/text.ts';
import type { Ping } from './types.ts';
import { ping } from './bark.ts';
import type { BarkSettings } from './settings.ts';

export const POLL_MS = 2 * SECOND_MS; // for what time alone decides (a settled job) and agents without the changes feed
export const SETTLE_MS = 2 * MINUTE_MS; // without a new run before an orchestrator's job is done
export const QUICK_SETTLE_MS = 2 * SECOND_MS; // covers a follow-up T3 queues as the run ends
export const PER_THREAD_GAP_MS = 30 * SECOND_MS;
export const HOURLY_CAP = 40;

export type Kind = 'question' | 'approval' | 'reply' | 'failed' | 'done' | 'stopped';
type Outcome = 'reply' | 'failed' | 'done' | 'stopped';
// kind -> (icon, action in the title, Bark level)
export const KINDS: Readonly<Record<Kind, readonly [string, string, string]>> = {
  question: ['❓', 'Answer needed', 'timeSensitive'],
  approval: ['✋', 'Approval needed', 'timeSensitive'],
  reply: ['💬', 'Reply needed', 'timeSensitive'],
  failed: ['❌', 'Failed', 'timeSensitive'],
  done: ['✅', 'Done', 'active'],
  stopped: ['⏸', 'Stopped', 'active'],
};
// the chat waits on its owner: sent however many pings went before
export const URGENT: ReadonlySet<Kind> = new Set(['question', 'approval', 'reply']);

// A top-level chat at work: from its first finished run until it pings (or a run of it is cancelled).
export interface Job {
  start: string | null; // when its first run was requested
  end: string; // when its latest run finished
  rid: string;
  status: string | null;
  title: string | null;
  proj: string | null;
  projId: string | null;
  last: string | null; // when its latest run was requested
  visitedAt?: string | null;
  asked?: boolean; // a person's message started its latest run
  told?: string; // the run told while the job's workers go on
}

export interface Found {
  tid: string;
  kind: Kind;
  title: string | null;
  proj: string | null;
  head: string;
  detail: string;
  since?: string | null; // when the job's first run was asked for (a finished chat's)
  at: number; // when it happened (ms)
  visitedAt?: string | null;
}

// What one poll needs to judge its jobs (contracts' `runtime.watch`).
export class Reads {
  readonly texts: Map<string, string>;
  readonly running: Set<string>;
  readonly workers: WorkerRun[];

  constructor(w: Watched) {
    this.texts = new Map(Object.entries(w.texts));
    this.running = new Set(w.running);
    this.workers = w.workers;
  }

  text(rid: string): string {
    return this.texts.get(rid) ?? '';
  }

  // The worker runs since the job began that are its own: its family's, or nobody's in its project (started through
  // the API, which T3 names no lead for).
  held(tid: string, job: Job): WorkerRun[] {
    const { projId, start } = job;
    if (projId === null || start === null) return [];
    return this.workers.filter((w) => w.projectId === projId && w.requestedAt >= start && (!w.root || w.root === tid));
  }

  working(tid: string, job: Job): boolean {
    return this.held(tid, job).some((w) => w.going);
  }

  // The chat, or a worker it holds for, still has a run going. A question, and the answer to a person's message, wait
  // on no worker.
  busy(tid: string, job: Job, asks = false): boolean {
    return this.running.has(tid) || (!asks && !job.asked && this.working(tid, job));
  }

  // When a job went quiet: its last run's end, or a later worker's, whose report is about to wake the chat.
  quietSince(tid: string, job: Job): number {
    const ends = job.asked ? [] : this.held(tid, job).map((w) => epochMs(w.completedAt ?? null));
    return Math.max(epochMs(job.end), ...ends);
  }

  // Ms of quiet before a job is done: longer for orchestrators, woken once per worker report. One whose latest run
  // began after every worker of its family ended has had its reports.
  settle(tid: string, job: Job): number {
    if (job.asked) return QUICK_SETTLE_MS;
    const last = job.last ?? '';
    const heard = this.held(tid, job).every((w) => w.root === tid && w.completedAt && w.completedAt <= last);
    return heard ? QUICK_SETTLE_MS : SETTLE_MS;
  }
}

function newJob(start: string | null): Job {
  return { start, end: '', rid: '', status: null, title: null, proj: null, projId: null, last: null };
}

function outcome(reads: Reads, tid: string, job: Job, kind: Outcome): Found {
  const found = { tid, kind, title: job.title, proj: job.proj, at: epochMs(job.end), visitedAt: job.visitedAt ?? null };
  return kind === 'reply'
    ? {
        ...found,
        head: lastQuestion(plain(reads.text(job.rid), 10 ** 6)),
        detail: plain(reads.text(job.rid)),
      }
    : {
        ...found,
        head: '',
        detail: plain(reads.text(job.rid)) || (kind === 'failed' ? 'The run stopped with an error.' : 'Finished.'),
        since: job.start,
      };
}

// The runs that finished since `from`, and what they and the jobs under way came to (`jobs`: this agent's, kept
// across polls); the newest finish seen.
export function finishedRuns(
  jobs: Map<string, Job>,
  w: Watched,
  s: BarkSettings,
  at: number,
  from: string,
): [Found[], string] {
  let runMark = from;
  const events: Found[] = [];
  const reads = new Reads(w);
  for (const r of w.runs) {
    if ((r.done ?? '') > runMark) runMark = r.done ?? '';
    if (r.worker) continue;
    if (r.status === 'cancelled') {
      jobs.delete(r.tid);
      continue;
    }
    const job = jobs.get(r.tid) ?? newJob(r.started);
    jobs.set(r.tid, job);
    Object.assign(job, {
      end: r.done ?? '',
      rid: r.rid,
      status: r.status,
      title: r.title,
      proj: r.proj,
      projId: r.projId,
      last: r.started,
      visitedAt: r.visitedAt ?? null,
      asked: r.asked ?? false,
    });
    if (r.status === 'failed' && r.limited) {
      jobs.delete(r.tid); // a usage limit: paused, not failed; the agent's resumer starts it again, no ping
    } else if (r.status === 'failed') {
      jobs.delete(r.tid);
      events.push(outcome(reads, r.tid, job, 'failed'));
    } else if (endsWithQuestion(reads.text(r.rid)) && !reads.busy(r.tid, job, true)) {
      jobs.delete(r.tid);
      events.push(outcome(reads, r.tid, job, 'reply'));
    }
  }
  for (const [tid, job] of jobs) {
    const asks = endsWithQuestion(reads.text(job.rid));
    if (reads.busy(tid, job, asks) || (!asks && at - reads.quietSince(tid, job) < reads.settle(tid, job))) continue;
    const told = job.told === job.rid;
    // an answer given while its workers go on: the job stays, so their reports still make one ping at the end
    if (!asks && reads.working(tid, job)) job.told = job.rid;
    else jobs.delete(tid);
    if (told) continue;
    if (asks) events.push(outcome(reads, tid, job, 'reply'));
    else if (epochMs(job.end) - epochMs(job.start) >= s.min_minutes * MINUTE_MS) {
      events.push(outcome(reads, tid, job, job.status === 'interrupted' ? 'stopped' : 'done'));
    }
  }
  return [events, runMark];
}

// The requests that began waiting since `from`, and the newest one seen.
export function newRequests(t3: T3ActivityApi, w: Watched, from: string): [Found[], string] {
  let reqMark = from;
  const events: Found[] = [];
  for (const r of w.requests) {
    if ((r.created ?? '') > reqMark) reqMark = r.created ?? '';
    if (r.status !== 'pending') continue;
    const [head, detail] = t3.describe(w.items[r.tid] ?? [], r.rqid, r.kind);
    events.push({
      tid: r.tid,
      kind: r.kind === 'user_input' ? 'question' : 'approval',
      title: r.title,
      proj: r.proj,
      head,
      detail,
      at: epochMs(r.created),
    });
  }
  return [events, reqMark];
}

// The same as a browser notification: what happened and the chat's title, never what was said.
export function browserFor(p: Ping, thread: string) {
  return { title: p.title, body: p.subtitle, url: p.url, tag: `chat/${thread}` };
}

// The Bark ping for one finding about an agent's chat, to the agent's owner.
export function pingFor(t3: T3ActivityApi, agent: string, person: string, f: Found): Ping {
  const [icon, action, level] = KINDS[f.kind];
  return ping({
    person,
    title: `${icon} ${action} · ${agent}`,
    body: f.head || firstSentence(f.detail),
    subtitle: short(f.title ?? '', 42),
    level,
    group: agent,
    kind: f.kind,
    profile: agent,
    url: t3.threadLink(agent, f.tid),
    at: f.at,
  });
}
