// A watch's states without Zod, so the web app can use them too (the machines are apps/backend/src/features/watches/*.machine.ts).
export const WATCH_STATES = [
  'mapping',
  'validating',
  'armed',
  'waiting_release',
  'watching',
  'hit',
  'fixing',
  'paused_rollback',
  'needs_you',
  'done',
  'stopped',
  'expired',
] as const;
export type WatchState = (typeof WATCH_STATES)[number];

// The states a watch ends in: nothing moves it on from them.
export const WATCH_OVER: readonly WatchState[] = ['done', 'stopped', 'expired'];
export const watchOver = (state: WatchState): boolean => WATCH_OVER.includes(state);

// What the standing of a claim or an issue reads from a watch (its view, or the same facts from its rows).
export interface StandingFacts {
  state: WatchState;
  releasedAt: number;
  claims: { id: string; state: string; checkedAt: number }[];
  hits: {
    id: string;
    claim: string;
    first: number;
    next: { who: 'you' | 'nobody'; by: number } | null;
    fix: { state: string; verdict: string; card: string } | null;
  }[];
  steps: { id: string; hits: string[]; command: string; doneAt: number }[];
}
type Hit = StandingFacts['hits'][number];
type Claimed = StandingFacts['claims'][number];

// Where a failing claim or a new issue stands: what every place that shows one reads, so they can't disagree.
export type Standing = 'needs_you' | 'fixing' | 'waiting' | 'checking' | 'not_ours' | 'noise' | 'broken';

const FIXING = new Set([
  'drafting',
  'pr_open',
  'reviewed',
  'changes_asked',
  'merging',
  'merge_running',
  'merged',
  'released',
]);

// The steps nobody did: after the release, until done or what they answer is confirmed. What to decide about an issue that
// isn't the PR's is asked on the Docket issue filed for it, not here; a command to run is still asked here.
export function leftSteps<S extends StandingFacts['steps'][number]>(
  w: Omit<StandingFacts, 'steps'> & { steps: S[] },
): S[] {
  if (!w.releasedAt) return [];
  const settled = (id: string, command: string) => {
    const hit = w.hits.find((h) => h.id === id);
    if (!hit) return false;
    if (!command && hit.fix?.verdict === 'not_ours' && hit.fix.card) return true;
    return hit.fix?.state === 'confirmed' || w.claims.some((c) => c.id === hit.claim && c.state === 'confirmed');
  };
  return w.steps.filter((s) => !s.doneAt && !(s.hits.length > 0 && s.hits.every((id) => settled(id, s.command))));
}

// The steps still asked for: the ones left, while the watch runs (a finished one still shows them).
export function openSteps<S extends StandingFacts['steps'][number]>(
  w: Omit<StandingFacts, 'steps'> & { steps: S[] },
): S[] {
  return watchOver(w.state) ? [] : leftSteps(w);
}

// A claim's current issue: the newest one raised for it.
export function currentHit<H extends { claim: string; first: number }>(hits: H[], claim: string): H | undefined {
  return hits.filter((h) => h.claim === claim).toSorted((a, b) => b.first - a.first)[0];
}

// An issue's standing, null when its fix's own words say it (and nothing asks a person).
export function hitStanding(w: StandingFacts, hit: Hit, now: number, checkedAt = 0): Standing | null {
  if (openSteps(w).some((s) => s.hits.includes(hit.id))) return 'needs_you';
  const state = hit.fix?.state ?? '';
  if (state === 'waiting_owner') return 'needs_you';
  if (FIXING.has(state)) return 'fixing';
  if (w.steps.some((s) => s.hits.includes(hit.id) && s.doneAt > checkedAt)) return 'checking';
  if (hit.fix?.verdict === 'not_ours') return hit.next?.who === 'nobody' && hit.next.by > now ? 'waiting' : 'not_ours';
  return hit.fix?.verdict === 'noise' ? 'noise' : null;
}

// A claim's standing, null for one that is neither failing nor waiting on a step: its own words say where it is.
export function claimStanding(w: StandingFacts, claim: Claimed, now: number): Standing | null {
  const hit = currentHit(w.hits, claim.id);
  if (hit && openSteps(w).some((s) => s.hits.includes(hit.id))) return 'needs_you';
  if (claim.state !== 'failing') return null;
  return (hit && hitStanding(w, hit, now, claim.checkedAt)) ?? 'broken';
}

export const MAX_OPTIONS = 4; // of one decision

// A step the owner may answer: a decision, or one with no command (it may be a question in words).
export const answerable = (s: { command: string }): boolean => !s.command;

// How long a watch is asked to check production after its release, in hours (extending it has no limit).
export const MIN_HOURS = 1;
export const MAX_HOURS = 24;
export const MAX_EXTEND_HOURS = 24 * 365; // one extension's size, not a total
