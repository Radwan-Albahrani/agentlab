// The phone-ping loop: reads each agent's T3 database (the host agent's through its Accounts app) and pings its owner
// once per finished top-level chat or pending request. It senses; each ping it decides on is a `bark` job in the hub's
// queue, which delivers it.
import type { Watched, WorkerRun } from '@agentlab/core/runtime';
import { epoch } from '@agentlab/platform/utils/time';
import { describeApproval, describeQuestion, requestItem, type T3Activity } from '../chats/hub/index.ts';
import type { Ping } from './bark.client.ts';
import { ping } from './utils/bark.ts';
import type { SentApi } from './sent.service.ts';
import type { PushApi } from './service.ts';
import type { BarkSettings } from './utils/settings.ts';
import { endsWithQuestion, firstSentence, lastQuestion, plain, short } from '../../hub/utils/text.ts';

export const POLL = 4; // s, until the agents' Accounts apps tell what their chats did through a changes feed
export const SETTLE = 120; // s without a new run before an orchestrator's job is done
export const QUICK_SETTLE = 10;
export const PER_THREAD_GAP = 30;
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

// A top-level chat at work: from its first finished run until it pings (or a run of it is cancelled).
export interface Job {
  start: string | null; // when its first run was requested
  end: string; // when its latest run finished
  rid: string;
  status: string | null;
  title: string | null;
  proj: string | null;
  projId: string | null;
  workers: boolean; // orchestrator: worker chats ran in its project since it began
}

interface Found {
  tid: string;
  kind: Kind;
  title: string | null;
  proj: string | null;
  head: string;
  detail: string;
}

// What one poll needs to judge its jobs (contracts' `runtime.watch`).
class Reads {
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

  // A worker chat in the job's project had a run since the job began (`running`: one still going).
  ran(job: Job, running: boolean): boolean {
    if (job.projId === null || job.start === null) return false;
    const start = job.start;
    return this.workers.some((w) => w.projectId === job.projId && w.requestedAt >= start && (w.going || !running));
  }

  // The chat, or a worker in its project since the job began, still has a run going.
  busy(tid: string, job: Job): boolean {
    return this.running.has(tid) || this.ran(job, true);
  }

  // Seconds of quiet before a job is done: longer for orchestrators, woken once per worker report.
  settle(job: Job): number {
    if (!job.workers) job.workers = this.ran(job, false);
    return job.workers ? SETTLE : QUICK_SETTLE;
  }
}

export class Watcher {
  readonly status = new Map<string, string>(); // agent -> 'watching' or what went wrong
  readonly jobs = new Map<string, Map<string, Job>>(); // agent -> {thread: job running or settling}
  private readonly hour = new Map<string, number[]>(); // person -> their pings in the last hour
  private readonly t3: T3Activity;
  private readonly settings: PushApi;
  private readonly sent: SentApi; // each agent's watermarks and each chat's last ping, kept across restarts
  private readonly owner: (agent: string) => string; // their phone alone hears about the agent
  private readonly deliver: (p: Ping) => Promise<unknown>;

  constructor(
    t3: T3Activity,
    settings: PushApi,
    sent: SentApi,
    owner: (agent: string) => string,
    deliver: (p: Ping) => Promise<unknown>,
  ) {
    this.t3 = t3;
    this.settings = settings;
    this.sent = sent;
    this.owner = owner;
    this.deliver = deliver;
  }

  async round(profiles: string[]): Promise<void> {
    for (const p of profiles) {
      try {
        await this.check(p);
        this.status.set(p, 'watching');
      } catch (error) {
        const e = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
        this.status.set(p, e.slice(0, 120));
      }
    }
  }

  async check(p: string, at = Date.now() / 1000): Promise<void> {
    const mark = this.sent.pingMark(p, at);
    const jobs = this.jobs.get(p) ?? new Map<string, Job>();
    const w = await this.t3.watch(p, {
      mark: mark ?? null,
      jobs: [...jobs].map(([tid, j]) => ({ tid, rid: j.rid, projId: j.projId, start: j.start })),
    });
    if (w.start) {
      this.sent.setPingMark(p, w.start); // start from now: no backlog
      this.t3.environment(p); // an asked agent answers its ids behind this, so its first ping links to the chat
      return;
    }
    const s = this.settings.settings(this.owner(p));
    const [runEvents, runMark] = this.finishedRuns(w, p, s, at, mark?.runs ?? '');
    const [reqEvents, reqMark] = this.newRequests(w, mark?.requests ?? '');
    this.sent.setPingMark(p, { runs: runMark, requests: reqMark }); // only once both read cleanly: a failed poll is redone
    for (const f of [...runEvents, ...reqEvents]) await this.emit(p, f, s, at);
  }

  private finishedRuns(w: Watched, p: string, s: BarkSettings, at: number, from: string): [Found[], string] {
    let runMark = from;
    const jobs = this.jobs.get(p) ?? new Map<string, Job>();
    this.jobs.set(p, jobs);
    const events: Found[] = [];
    const runs = w.runs;
    const reads = new Reads(w);
    for (const r of runs) {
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
      });
      if (r.status === 'failed' && r.limited) {
        jobs.delete(r.tid); // a usage limit: paused, not failed; the agent's resumer starts it again, no ping
      } else if (r.status === 'failed') {
        jobs.delete(r.tid);
        events.push(outcome(reads, r.tid, job, 'failed'));
      } else if (endsWithQuestion(reads.text(r.rid)) && !reads.busy(r.tid, job)) {
        jobs.delete(r.tid);
        events.push(outcome(reads, r.tid, job, 'reply'));
      }
    }
    for (const [tid, job] of jobs) {
      if (at - epoch(job.end) < reads.settle(job) || reads.busy(tid, job)) continue;
      jobs.delete(tid);
      if (endsWithQuestion(reads.text(job.rid))) events.push(outcome(reads, tid, job, 'reply'));
      else if (epoch(job.end) - epoch(job.start) >= s.min_minutes * 60) {
        events.push(outcome(reads, tid, job, job.status === 'interrupted' ? 'stopped' : 'done'));
      }
    }
    return [events, runMark];
  }

  private newRequests(w: Watched, from: string): [Found[], string] {
    let reqMark = from;
    const events: Found[] = [];
    for (const r of w.requests) {
      if ((r.created ?? '') > reqMark) reqMark = r.created ?? '';
      if (r.status !== 'pending') continue;
      const item = requestItem(w.items[r.tid] ?? [], r.rqid);
      const [head, detail] = r.kind === 'user_input' ? describeQuestion(item) : describeApproval(item);
      events.push({
        tid: r.tid,
        kind: r.kind === 'user_input' ? 'question' : 'approval',
        title: r.title,
        proj: r.proj,
        head,
        detail,
      });
    }
    return [events, reqMark];
  }

  private async emit(p: string, f: Found, s: BarkSettings, at: number): Promise<void> {
    const person = this.owner(p);
    // no phone linked, or one Bark has no push token for: nothing to send, nothing logged
    if (s.muted || !s.device_key || s.reregister || !person) return;
    const hour = (this.hour.get(person) ?? []).filter((t) => at - t < 3600);
    this.hour.set(person, hour);
    if (hour.length >= HOURLY_CAP) return;
    if ((f.kind === 'done' || f.kind === 'stopped') && at - (this.sent.pingedAt(f.tid) ?? 0) < PER_THREAD_GAP) return;
    this.sent.setPingedAt(f.tid, at);
    hour.push(at);
    const [icon, action, level] = KINDS[f.kind];
    await this.deliver(
      ping({
        person,
        title: `${icon} ${action} · ${p}`,
        body: f.head || firstSentence(f.detail),
        subtitle: short(f.title ?? '', 42),
        level,
        group: p,
        kind: f.kind,
        profile: p,
        url: this.t3.threadLink(p, f.tid),
      }),
    );
  }
}

function newJob(start: string | null): Job {
  return { start, end: '', rid: '', status: null, title: null, proj: null, projId: null, workers: false };
}

function outcome(reads: Reads, tid: string, job: Job, kind: Outcome): Found {
  return kind === 'reply'
    ? {
        tid,
        kind,
        title: job.title,
        proj: job.proj,
        head: lastQuestion(plain(reads.text(job.rid), 10 ** 6)),
        detail: plain(reads.text(job.rid)),
      }
    : {
        tid,
        kind,
        title: job.title,
        proj: job.proj,
        head: '',
        detail: plain(reads.text(job.rid)) || (kind === 'failed' ? 'The run stopped with an error.' : 'Finished.'),
      };
}
