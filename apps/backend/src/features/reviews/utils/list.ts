// The open pull requests as the hub lists them: re-read from GitHub through the App, each with its latest review; who can work
// on their repositories and which private ones the App sees (the hub's pickers); the monthly prune of old QA screenshots.
import {
  closedLine,
  type Detail,
  type GithubBeat,
  type PullReview,
  type PullRow,
  type RunPos,
} from '@agentlab/platform/companion';
import * as triage from '@agentlab/platform/review/triage';
import { errorText } from '@agentlab/platform/utils/text';
import { DAY_MS, HOUR_MS, MINUTE_MS } from '@agentlab/platform/utils/time';
import { GitHubError, type GitHub } from '@/features/github/index.ts';
import type { CardRow, Task } from '@/features/tasks/index.ts';
import { REVIEW } from '@/features/reviews/review.machine.ts';
import { run, verdictOf } from './batch.ts';
import { config, COMP, github, log, machine, reviewOf, save, state } from './host.ts';
import { app, now } from './lookup.ts';
import * as pulls from './pulls.ts';

const PEOPLE_EVERY_MS = HOUR_MS;

export const PULLS_EVERY_MS = 2 * MINUTE_MS; // between re-reads of the open PRs (a poll scheduler), so the hub's list is fresh

// Re-read the open PRs; a failure keeps the last list.
export async function refresh(): Promise<void> {
  const a = app();
  if (!a) {
    state.pulls = [];
    save();
    return;
  }
  try {
    const found = await pulls.openPulls(a);
    const accounts = (await a.installations()).map((i) => i.account);
    const bot = await a.slug();
    state.pulls = found;
    Object.assign(github.status, { ready: true, error: '', bot, accounts, at: now() });
  } catch (error) {
    log.warn('pull requests unavailable:', errorText(error));
    Object.assign(github.status, { error: errorText(error).slice(0, 200), at: now() });
  }
  await refreshPeople(a);
  save();
}

// The poll scheduler's run: the list re-read (the pass publishes it on its next beat).
export async function refreshPulls(): Promise<void> {
  await refresh();
}

// Hourly: who can work on the repos with open PRs, and the App's private repos (the hub's pickers). Failures keep the
// last lists.
async function refreshPeople(a: GitHub): Promise<void> {
  const known = state.github_people;
  if (known && now() - known.at < PEOPLE_EVERY_MS) return;
  let found = known?.list ?? [];
  try {
    found = await pulls.people(a, state.pulls ?? []);
  } catch (error) {
    log.warn('GitHub people unavailable:', errorText(error));
  }
  let repos = state.github_repos?.list ?? [];
  try {
    repos = (await a.repositories())
      .filter((r) => r.private)
      .map((r) => r.name)
      .sort((x, y) => (x.toLowerCase() < y.toLowerCase() ? -1 : x.toLowerCase() > y.toLowerCase() ? 1 : 0));
  } catch (error) {
    log.warn('GitHub repositories unavailable:', errorText(error));
  }
  state.github_people = { at: now(), list: found };
  state.github_repos = { at: now(), list: repos };
}

// The hub's PR list, each with its latest review (card: publish.card). A queued review names its job: the hub reads
// from the jobs API whether it waits for a slot, retries (and when) or failed (and why).
export function rows(card: (k: string, t: Task) => CardRow): PullRow[] {
  const queued = new Map(
    run()
      .filter((e) => REVIEW.is(e.state, 'queued'))
      .map((e) => [e.id ?? '', e]),
  );
  const entries = run();
  const runPos = new Map<string, RunPos>(
    entries.map((e, i) => [e.id ?? '', { n: i + 1, of: entries.length, done: Boolean(verdictOf(e)) }]),
  );
  const newest = new Map<string, [string, Task]>();
  for (const [tk, task] of Object.entries(state.tasks)) {
    const pr = reviewOf(task).id;
    const had = pr ? newest.get(pr) : undefined;
    if (pr && (!had || task.start > had[1].start)) newest.set(pr, [tk, task]);
  }
  const out: PullRow[] = [];
  for (const p of state.pulls ?? []) {
    const found = newest.get(p.id);
    let review: PullReview | null = null;
    const waiting = queued.get(p.id);
    if (waiting) {
      review = { status: 'queued', outcome: queuedWhy(), task: '', head: '', at: '' };
      if (waiting.job) review.job = waiting.job;
    } else if (found) {
      const [k, t] = found;
      const c = card(k, t);
      const r = reviewOf(t);
      review = {
        status: c.status,
        outcome: r.summary || c.outcome || closedLine(t.closed),
        task: k,
        head: r.published || r.head || '',
        at: t.start,
        url: r.url ?? '',
      };
      if (r.counts) review.counts = r.counts;
      if (r.plan) {
        const { complexity, risk, guard, sized, reviewer, advised, escalations } = r.plan;
        review.plan = {
          complexity,
          risk,
          guard,
          sized,
          reviewer: reviewer.model,
          ...(advised ? { advised } : {}),
          ...(escalations?.length ? { escalations: escalations.map(triage.escalationLine) } : {}),
          lanes: r.plan.lanes.length,
          models: triage.detailLine(r.plan),
        };
      }
      const pause = c.status === 'paused' ? machine.paused(t) : null;
      if (pause) review.resumes_at = pause.resumes_at;
      if (pause?.why === 'signin') review.signin = true;
      if (r.detail && !['working', 'waiting', 'paused'].includes(c.status)) review.detail = r.detail as Detail;
    }
    const pos = runPos.get(p.id);
    if (review && pos) review.run = pos;
    out.push({ ...p, review });
  }
  return out;
}

// What a queued review waits for, as far as the companion knows without asking the queue: a slot, or nothing.
function queuedWhy(): string {
  return busy() >= config.reviewSlots() ? 'Waiting for a free slot' : 'Starting';
}

// Review chats running now.
export function busy(): number {
  return Object.values(state.tasks).filter((t) => reviewOf(t).id && machine.running(t)).length;
}

const PRUNE_EVERY_MS = 30 * DAY_MS;

// Monthly pulls.pruneEvidence of old QA screenshots.
export async function pruneTick(): Promise<void> {
  const a = app();
  const evidence = config.evidenceRepo();
  if (!a || !evidence) return;
  if (state.evidence_pruned === undefined) {
    state.evidence_pruned = now();
    save();
  }
  if (now() - (state.evidence_pruned ?? 0) < PRUNE_EVERY_MS) return;
  state.evidence_pruned = now();
  save();
  let dropped: number;
  try {
    dropped = await pulls.pruneEvidence(a, evidence, now());
  } catch (error) {
    if (!(error instanceof GitHubError)) throw error;
    log.warn('evidence prune failed:', error.message);
    COMP.event('failed', `Could not prune ${evidence}`, { detail: error.message.slice(0, 300), ok: false });
    return;
  }
  if (dropped) COMP.event('cleanup', `Pruned ${dropped} old QA screenshots from ${evidence}`);
}

export function heartbeat(): GithubBeat {
  app();
  return { ...github.status, people: state.github_people?.list ?? [], repos: state.github_repos?.list ?? [] };
}
