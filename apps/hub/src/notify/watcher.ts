// The phone-ping loop: reads each agent's T3 database and pings its owner once per finished top-level chat or pending
// request. It senses; each ping it decides on is a `bark` job in the hub's queue, which delivers it.
import { epoch, Project, Request, Run, Thread, isWorker, type T3 } from '@agentlab/t3db';
import { asc, eq, gt, sql } from 'drizzle-orm';
import { ping, type Ping } from './bark.ts';
import { limitedRun } from './limited.ts';
import type { BarkSettings, PhoneSettings } from './settings.ts';
import {
  describeApproval,
  describeQuestion,
  lastTexts,
  requestItem,
  requestItems,
  runErrors,
  runningChats,
  workerRuns,
  type T3Files,
  type WorkerRun,
} from './t3.ts';
import { endsWithQuestion, firstSentence, lastQuestion, plain, short } from './text.ts';

export const POLL = 4; // s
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

interface Finished {
  rid: string;
  tid: string;
  status: string | null;
  started: string | null;
  done: string | null;
  title: string | null;
  worker: boolean;
  projId: string | null;
  proj: string | null;
}

interface Found {
  tid: string;
  kind: Kind;
  title: string | null;
  proj: string | null;
  head: string;
  detail: string;
}

// What one poll needs to judge its jobs, read with a query per kind (never one per job).
class Reads {
  readonly texts: Map<string, string>;
  readonly running: Set<string>;
  readonly workers: WorkerRun[];

  constructor(db: T3, jobs: Map<string, Job>, runs: Finished[]) {
    const spans: [string | null, string | null][] = [
      ...[...jobs.values()].map((j): [string | null, string | null] => [j.projId, j.start]),
      ...runs.map((r): [string | null, string | null] => [r.projId, r.started]),
    ];
    const known = spans.filter((s): s is [string, string] => s[0] !== null && s[1] !== null);
    this.texts = lastTexts(db, new Set([...[...jobs.values()].map((j) => j.rid), ...runs.map((r) => r.rid)]));
    this.running = runningChats(db, new Set([...jobs.keys(), ...runs.map((r) => r.tid)]));
    const oldest = known.map(([, start]) => start).sort()[0];
    this.workers = oldest === undefined ? [] : workerRuns(db, new Set(known.map(([p]) => p)), oldest);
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
  private readonly mark = new Map<string, [string, string]>(); // agent -> (runs watermark, requests watermark)
  private readonly sentAt = new Map<string, number>();
  private readonly hour = new Map<string, number[]>(); // person -> their pings in the last hour
  private readonly t3: T3Files;
  private readonly settings: PhoneSettings;
  private readonly owner: (agent: string) => string; // their phone alone hears about the agent
  private readonly deliver: (p: Ping) => Promise<unknown>;

  constructor(
    t3: T3Files,
    settings: PhoneSettings,
    owner: (agent: string) => string,
    deliver: (p: Ping) => Promise<unknown>,
  ) {
    this.t3 = t3;
    this.settings = settings;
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
    let found: Found[] = [];
    let s: BarkSettings | undefined;
    const first = this.t3.read(p, (db) => {
      if (!this.mark.has(p)) {
        // start from now: no backlog
        const runs = db
          .select({ m: sql<string>`coalesce(max(${Run.completedAt}), '')` })
          .from(Run)
          .get();
        const reqs = db
          .select({ m: sql<string>`coalesce(max(${Request.createdAt}), '')` })
          .from(Request)
          .get();
        this.mark.set(p, [runs?.m ?? '', reqs?.m ?? '']);
        return true;
      }
      s = this.settings.load(this.owner(p));
      const [runEvents, runMark] = this.finishedRuns(db, p, s, at);
      const [reqEvents, reqMark] = this.newRequests(db, p);
      this.mark.set(p, [runMark, reqMark]); // only once both read cleanly: a failed poll is redone
      found = [...runEvents, ...reqEvents];
      return false;
    });
    if (first || !s) return;
    for (const f of found) await this.emit(p, f, s, at);
  }

  private finishedRuns(db: T3, p: string, s: BarkSettings, at: number): [Found[], string] {
    let runMark = this.mark.get(p)?.[0] ?? '';
    const jobs = this.jobs.get(p) ?? new Map<string, Job>();
    this.jobs.set(p, jobs);
    const events: Found[] = [];
    const runs: Finished[] = db
      .select({
        rid: Run.runId,
        tid: Run.threadId,
        status: Run.status,
        started: Run.requestedAt,
        done: Run.completedAt,
        title: Thread.title,
        worker: sql<number>`${isWorker()}`,
        projId: Thread.projectId,
        proj: Project.title,
      })
      .from(Run)
      .innerJoin(Thread, eq(Thread.threadId, Run.threadId))
      .leftJoin(Project, eq(Project.projectId, Thread.projectId))
      .where(gt(Run.completedAt, runMark))
      .orderBy(asc(Run.completedAt))
      .all()
      .map((r) => ({ ...r, worker: Boolean(r.worker) }));
    const reads = new Reads(
      db,
      jobs,
      runs.filter((r) => !r.worker && r.status !== 'cancelled'),
    );
    const failed = runs.filter((r) => !r.worker && r.status === 'failed');
    const errors = runErrors(db, new Set(failed.map((r) => r.tid)), new Set(failed.map((r) => r.rid)));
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
      if (r.status === 'failed' && limitedRun(errors.get(r.rid), [reads.text(r.rid)])) {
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

  private newRequests(db: T3, p: string): [Found[], string] {
    let reqMark = this.mark.get(p)?.[1] ?? '';
    const events: Found[] = [];
    const requests = db
      .select({
        rqid: Request.runtimeRequestId,
        tid: Request.threadId,
        kind: Request.kind,
        created: Request.createdAt,
        status: Request.status,
        title: Thread.title,
        proj: Project.title,
      })
      .from(Request)
      .innerJoin(Thread, eq(Thread.threadId, Request.threadId))
      .leftJoin(Project, eq(Project.projectId, Thread.projectId))
      .where(gt(Request.createdAt, reqMark))
      .orderBy(asc(Request.createdAt))
      .all();
    const items = requestItems(db, new Set(requests.filter((r) => r.status === 'pending').map((r) => r.tid)));
    for (const r of requests) {
      if ((r.created ?? '') > reqMark) reqMark = r.created ?? '';
      if (r.status !== 'pending') continue;
      const item = requestItem(items.get(r.tid) ?? [], r.rqid);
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
    if ((f.kind === 'done' || f.kind === 'stopped') && at - (this.sentAt.get(f.tid) ?? 0) < PER_THREAD_GAP) return;
    this.sentAt.set(f.tid, at);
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
  const text = reads.text(job.rid);
  if (kind === 'reply')
    return {
      tid,
      kind,
      title: job.title,
      proj: job.proj,
      head: lastQuestion(plain(text, 10 ** 6)),
      detail: plain(text),
    };
  const fallback = kind === 'failed' ? 'The run stopped with an error.' : 'Finished.';
  return { tid, kind, title: job.title, proj: job.proj, head: '', detail: plain(text) || fallback };
}
