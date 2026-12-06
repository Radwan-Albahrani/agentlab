// A watch as the hub shows it: its machines' states (the watch's, each claim's, each monitor's, each connector sign-in's,
// each fix's), the PR's way to production, and its jobs' next runs, read as they are, never inferred from other fields.
import { desc, eq } from 'drizzle-orm';
import type { WatchView } from '@agentlab/contracts/watch';
import { watchPoints } from '../db/index.ts';
import { measureOf } from './claims.ts';
import { verdictFor, type WatchJobs } from './engine.ts';
import { signalWords } from './release.ts';
import { asksSeen } from './spec.ts';
import * as store from './store.ts';
import { LIMITS } from './watch-machine.ts';

const POINTS = 48;

export async function viewOf(d: store.Store & { jobs: WatchJobs }, w: store.WatchRow): Promise<WatchView> {
  const monitors = store.monitorsOf(d, w.id);
  const servers = new Set(monitors.map((m) => m.spec.server));
  const signins = store.signinRows(d).filter((s) => servers.has(s.server));
  const points = d.db
    .select()
    .from(watchPoints)
    .where(eq(watchPoints.watchId, w.id))
    .orderBy(desc(watchPoints.to))
    .limit(POINTS * Math.max(1, monitors.length))
    .all();
  const seconds = (ms: number | null) => (ms === null ? null : ms / 1000);
  const config = w.config;
  return {
    id: w.id,
    repo: w.repo,
    number: w.number,
    title: w.title,
    url: w.url,
    by: w.by,
    app: w.called?.app ?? '',
    state: w.state,
    need: w.context.need,
    hours: w.context.hours,
    created: w.created,
    pr: w.pr,
    releasedAt: w.context.releasedAt,
    endsAt: w.context.endsAt,
    rollbackAt: w.context.rollbackAt,
    why: w.context.why,
    thread: w.thread,
    release: config ? signalWords(config.release) : '',
    asks: w.asks.map((a) => ({ server: a.server, tool: a.tool, args: JSON.stringify(a.args, null, 1) })),
    seen: w.asks.length ? asksSeen(w.repo, w.asks) : '',
    claims: store.claimsOf(d, w.id).map((c) => ({
      id: c.spec.id,
      kind: c.spec.kind,
      text: c.spec.text,
      state: c.state,
      measure: c.state === 'proposed' || c.state === 'not_observable' ? null : measureOf(c.spec, c.context),
      detail: c.context.detail,
      link: c.context.link,
      report: c.context.report,
    })),
    verdict: w.state === 'done' ? verdictFor(d, w) : '',
    monitors: monitors.map((m) => ({
      id: m.spec.id,
      title: m.spec.title,
      why: m.spec.why,
      server: m.spec.server,
      tool: m.spec.tool,
      claim: m.spec.claim,
      state: m.state,
      note: m.context.why,
      maybeNotThisPr: m.spec.maybeNotThisPr,
      op: m.spec.read.op,
      points: points
        .filter((p) => p.monitorId === m.spec.id)
        .slice(0, POINTS)
        .toReversed()
        .map((p) => ({ to: p.to, value: p.value, usual: p.usual, verdict: p.verdict })),
    })),
    hits: store
      .hitsOf(d, w.id)
      .sort((a, b) => b.first - a.first)
      .map((h) => ({
        id: h.id,
        monitor: h.monitorId,
        claim: h.claim,
        isNew: h.isNew,
        title: h.title,
        value: h.value,
        usual: h.usual,
        minutes: h.minutes,
        total: h.total,
        severe: h.severe,
        link: h.link,
        first: h.first,
        last: h.last,
        fix:
          h.fixState && h.fixContext
            ? {
                state: h.fixState,
                summary: h.fixContext.summary,
                pr: h.fixContext.pr,
                review: h.fixContext.review,
                reviewUrl: h.fixContext.reviewUrl,
                why: h.fixContext.why,
                sha: h.fixContext.sha,
              }
            : null,
      })),
    signins: signins.map((s) => ({ server: s.server, state: s.state, why: s.context.why })),
    next: { tick: seconds(await d.jobs.next(`tick-${w.id}`)), release: seconds(await d.jobs.next(`release-${w.id}`)) },
    lastTick: points[0]?.to ?? 0,
    budget: {
      wakes: w.context.wakes,
      maxWakes: LIMITS.wakes,
      fixes: w.context.fixes,
      maxFixes: LIMITS.fixes,
      reported: w.context.reported,
    },
    noSignal: w.noSignal,
    summary: w.summary,
    log: w.log.slice(-20),
  };
}
