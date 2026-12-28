// What only a person can do for a watch: the PR's own after-merge steps and the steps triage found, in one list on the
// watch. The same command (or words) is one step, whoever named it, and Done says it once for all of them.
import type { NextStep, Step } from '@agentlab/core/watch';
import { leftSteps, openSteps, type StandingFacts } from '@agentlab/core/watch-rules';
import { MAX_STEPS, type Manual } from './spec.ts';
import * as store from './store.ts';

const idOf = (s: { command: string; text: string }) => `step-${Bun.hash(s.command || s.text).toString(36)}`;

type Said = Pick<Step, 'text' | 'command' | 'why' | 'by' | 'hits' | 'decision'>;

const fresh = (s: Said): Step => ({
  id: idOf(s),
  ...s,
  doneAt: 0,
  doneBy: '',
});

// Past the cap the oldest done ones go first.
function capped(steps: Step[]): Step[] {
  const over = steps.length - MAX_STEPS;
  if (over <= 0) return steps;
  const done = steps.filter((s) => s.doneAt).toSorted((a, b) => a.doneAt - b.doneAt);
  const drop = new Set(done.slice(0, over).map((s) => s.id));
  return steps.filter((s) => !drop.has(s.id)).slice(-MAX_STEPS);
}

// The PR read (again): its steps replace the ones it named before, keeping what was done; triage's stay.
export function withManual(was: Step[], manual: Manual[]): Step[] {
  const steps = was.filter((s) => s.hits.length);
  for (const m of manual) {
    const why = [m.when, m.why].filter(Boolean).join(': ');
    const { decision } = m;
    const step = fresh({ text: m.text, command: m.command, why, by: 0, hits: [], ...(decision && { decision }) });
    if (steps.some((s) => s.id === step.id)) continue;
    const kept = was.find((s) => s.id === step.id);
    const answer = kept?.answer;
    steps.push(kept ? { ...step, doneAt: kept.doneAt, doneBy: kept.doneBy, ...(answer && { answer }) } : step);
  }
  return capped(steps);
}

// Triage's step for an issue. One the owner already did stays done: they are not asked twice ("Not done yet" asks again).
export function withAsked(was: Step[], hit: string, next: NextStep, why = ''): Step[] {
  if (next.who !== 'you' || !next.text) return was;
  const id = idOf(next);
  const { text, command, by, decision } = next;
  if (!was.some((s) => s.id === id))
    return capped([...was, fresh({ text, command, why, by, hits: [hit], ...(decision && { decision }) })]);
  return was.map((s) => {
    if (s.id !== id) return s;
    const hits = s.hits.includes(hit) ? s.hits : [...s.hits, hit];
    // options found on a second look are offered while the step is still open
    return { ...s, hits, by: by || s.by, ...(decision && !s.doneAt && { decision }) };
  });
}

// The watch's rows as the shared standing reads them.
export function factsOf(d: store.Store, w: store.WatchRow): StandingFacts & { steps: Step[] } {
  const hits = store.hitsOf(d, w.id);
  return {
    state: w.state,
    releasedAt: w.context.releasedAt,
    claims: store.claimsOf(d, w.id).map((c) => ({ id: c.spec.id, state: c.state, checkedAt: c.context.checkedAt })),
    hits: hits.map((h) => ({
      id: h.id,
      claim: h.claim,
      first: h.first,
      next: h.fixContext?.next ?? null,
      fix: h.fixState
        ? {
            state: store.fixHolder(hits, h).fixState ?? h.fixState,
            verdict: h.fixContext?.verdict ?? '',
            card: h.fixContext?.card ?? '',
          }
        : null,
    })),
    steps: w.context.steps,
  };
}

export const openStepsOf = (d: store.Store, w: store.WatchRow): Step[] => openSteps(factsOf(d, w));
export const leftStepsOf = (d: store.Store, w: store.WatchRow): Step[] => leftSteps(factsOf(d, w));

export const commandsOf = (steps: Step[]) => new Set(steps.flatMap((s) => (s.command ? [s.command] : [])));
