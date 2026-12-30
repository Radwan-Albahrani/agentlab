// Home's "Working now" beyond the chats: Docket's runs on every board the person is on, and a row for what else their
// agents do or wait on, each read from the feature that holds it. Their own only, admins included.
import { BUILDS_QUEUE } from '@agentlab/core/build-runs';
import type { WorkingRun } from '@agentlab/core/docket';
import type { WorkingRow } from '@agentlab/core/hub';
import { watchOver, type WatchView } from '@agentlab/core/watch';
import { isHostAgent } from '@agentlab/platform/cluster';
import type { PullReview } from '@agentlab/platform/companion';
import { ownWatches, shownCompanions } from '@/features/agents/index.ts';
import { mine, mineCompanion, shown, shownProfiles, type View } from '@/features/display/index.ts';

export interface Working {
  runs: WorkingRun[];
  rows: WorkingRow[];
  covered: string[];
}

type Row<K extends WorkingRow['kind']> = Extract<WorkingRow, { kind: K }>;

// states whose work a fix's run can stand for
const FIXING = new Set<WatchView['state']>(['hit', 'fixing', 'watching']);
const REVIEWING = new Set(['queued', 'working', 'waiting', 'paused']);

const pullKey = (repo: string, number: number): string => `${repo}#${number}`.toLowerCase();

async function watchRows(v: View, runs: ReadonlySet<string>, covered: Set<string>): Promise<Row<'watch'>[]> {
  const out: Row<'watch'>[] = [];
  for (const [agent, watches] of await ownWatches(v)) {
    for (const w of watches) {
      if (watchOver(w.state)) continue;
      for (const thread of [w.thread, w.checks.thread]) if (thread) covered.add(thread);
      if (w.state === 'needs_you') continue; // Needs you asks it, on the same page
      if (FIXING.has(w.state) && w.hits.some((h) => runs.has(h.fix?.run ?? ''))) continue; // its fix's run shows instead
      const { id, repo, number, title, state } = w;
      out.push({ kind: 'watch', agent, id, repo, number, title, state, next: w.next.check });
    }
  }
  return out;
}

function reviewRows(v: View, pulls: ReadonlySet<string>, covered: Set<string>): Row<'review'>[] {
  if (!shown(v.ctx, 'companion.pulls')) return [];
  const out: Row<'review'>[] = [];
  for (const c of shownCompanions(v)) {
    if (!mineCompanion(v.ctx, c.name)) continue;
    for (const p of c.pulls) {
      const review = p['review'] as PullReview | null | undefined;
      if (!review?.status || !REVIEWING.has(review.status)) continue;
      const thread = c.tasks.find((t) => t.id === review.task)?.thread;
      if (thread) covered.add(thread);
      const repo = String(p['repo']);
      const number = Number(p['number']);
      if (pulls.has(pullKey(repo, number))) continue; // its run shows it
      out.push({
        kind: 'review',
        agent: c.profile,
        companion: c.name,
        repo,
        number,
        title: typeof p['title'] === 'string' ? p['title'] : '',
        status: review.status as Row<'review'>['status'],
        note: review.status === 'queued' ? (review.outcome ?? '') : '',
        until: review.resumes_at ?? null,
      });
    }
  }
  return out;
}

async function kitRows(v: View, agents: string[], covered: Set<string>): Promise<Row<'kit'>[]> {
  const found = await Promise.all(agents.map(async (agent) => ({ agent, kit: await v.services.agents.kitNow(agent) })));
  return found.flatMap(({ agent, kit }) => {
    if (!kit) return [];
    if (kit.thread) covered.add(kit.thread);
    return [{ kind: 'kit' as const, agent, repo: kit.repo, since: kit.since }];
  });
}

async function buildRows(v: View, agents: string[]): Promise<Row<'build'>[]> {
  if (!agents.length) return [];
  // a host that doesn't answer leaves the rest of the board as it is
  const got = await v.services.host.api.list({ queue: BUILDS_QUEUE }).catch(() => ({ jobs: [] }));
  return got.jobs.flatMap((j) => {
    const [agent = '', name = ''] = j.id.split('~');
    if (j.queue !== BUILDS_QUEUE || !agents.includes(agent)) return [];
    if (j.state === 'completed' || j.state === 'failed' || j.state === 'cancelled') return [];
    const progress = typeof j.progress === 'object' ? j.progress?.['waits'] : undefined;
    const waits = typeof progress === 'string' ? progress : j.state === 'active' ? '' : 'waits for its turn';
    return [{ kind: 'build' as const, agent, id: j.id, name, waits, since: j.createdAt }];
  });
}

// Chats a usage limit paused, but those a run or another row already shows.
function limitRows(v: View, agents: string[], runs: WorkingRun[], covered: ReadonlySet<string>): Row<'limit'>[] {
  const issues = new Set(runs.map((r) => r.card.identifier));
  return agents.flatMap((agent) => {
    const left = v.services.t3
      .paused(agent)
      .filter((c) => !covered.has(c.thread) && !issues.has(c.title.trim().split(' ')[0] ?? ''));
    if (!left.length) return [];
    const resets = left.flatMap((c) => (c.resets_at === null ? [] : [c.resets_at]));
    return [{ kind: 'limit' as const, agent, chats: left.length, until: resets.length ? Math.min(...resets) : null }];
  });
}

export async function working(v: View): Promise<Working> {
  const own = shownProfiles(v.ctx).filter((p) => mine(v.ctx, p));
  const docket = await v.docket.working(v.identity);
  const runs = docket?.runs ?? [];
  const covered = new Set<string>();
  const [watches, kits, builds] = await Promise.all([
    watchRows(v, new Set(runs.map((r) => r.run)), covered),
    kitRows(
      v,
      own.filter((p) => !isHostAgent(v.ctx.cluster, p)),
      covered,
    ),
    buildRows(v, own),
  ]);
  const reviews = reviewRows(
    v,
    new Set(runs.flatMap(({ card }) => (card.pr ? [pullKey(card.pr.repo, card.pr.number)] : []))),
    covered,
  );
  const mentions = (docket?.mentions ?? []).map((m): Row<'mention'> => {
    if (m.thread) covered.add(m.thread);
    const { id, agent, companion, identifier, title, started } = m;
    return { kind: 'mention', agent, id, companion, identifier, title, started, since: m.asked };
  });
  const limits = limitRows(v, own, runs, covered);
  return { runs, rows: [...watches, ...reviews, ...builds, ...kits, ...mentions, ...limits], covered: [...covered] };
}
