import type {
  ClaimState,
  FixState,
  MonitorState,
  SigninState,
  Tone,
  Verdict,
  Watch,
  WatchClaim,
  WatchHit,
  WatchMonitor,
  WatchNeed,
  WatchState,
} from '../api/types';
import { ago, capitalize, plural, timeOfDay, upcoming } from './format';

// A PR watch's words: every card state, need, stage, claim, monitor, fix and sign-in state has its copy here, keyed
// by the machines' own states (the card reads them as they are and never works a state out of other fields). A watch
// follows one PR to production, then checks there that it did what it said and broke nothing new.

interface Pill {
  label: string;
  tone: Exclude<Tone, ''>;
  live?: boolean;
  icon: string;
}

export const WATCH_STATE: Record<WatchState, Pill> = {
  mapping: { label: 'Reading the PR', tone: 'info', live: true, icon: 'search' },
  validating: { label: 'Trying its checks', tone: 'info', live: true, icon: 'checklist' },
  armed: { label: 'Waiting for merge', tone: 'idle', icon: 'branch' },
  waiting_release: { label: 'Merged', tone: 'info', icon: 'clock' },
  watching: { label: 'Checking', tone: 'ok', live: true, icon: 'eye' },
  hit: { label: 'New issue', tone: 'bad', live: true, icon: 'alert' },
  fixing: { label: 'Fixing', tone: 'warn', icon: 'branch' },
  paused_rollback: { label: 'Rolled back', tone: 'warn', icon: 'pause' },
  needs_you: { label: 'Needs you', tone: 'warn', icon: 'alert' },
  done: { label: 'Done', tone: 'ok', icon: 'check' },
  stopped: { label: 'Stopped', tone: 'idle', icon: 'close' },
  expired: { label: 'Ended', tone: 'idle', icon: 'clock' },
};

/** The answer at the end: every claim confirmed and nothing new broke, some not confirmed, or it didn't work. */
export const VERDICT: Record<Verdict, Pill> = {
  verified: { label: 'Verified', tone: 'ok', icon: 'check' },
  partly: { label: 'Partly verified', tone: 'warn', icon: 'info' },
  failed: { label: 'Didn’t work', tone: 'bad', icon: 'alert' },
};

/** The card's pill: the verdict once it is done, else its state. */
export const watchPill = (w: Pick<Watch, 'state' | 'verdict'>): Pill =>
  w.state === 'done' && w.verdict ? VERDICT[w.verdict] : WATCH_STATE[w.state];

export const CLAIM_STATE: Record<ClaimState, Pill> = {
  proposed: { label: 'To check', tone: 'idle', icon: 'list' },
  watching: { label: 'Checking', tone: 'info', live: true, icon: 'eye' },
  confirmed: { label: 'Confirmed', tone: 'ok', icon: 'check' },
  not_confirmed: { label: 'Not confirmed', tone: 'warn', icon: 'info' },
  failing: { label: 'Failing', tone: 'bad', icon: 'alert' },
  not_observable: { label: 'Can’t check', tone: 'idle', icon: 'close' },
};

function round(n: number): string {
  return n >= 10 || Number.isInteger(n) ? String(Math.round(n)) : n.toFixed(1);
}

const withUnit = (n: number, unit: string) => (unit === '/h' ? `${round(n)}/h` : unit ? `${round(n)} ${unit}` : round(n));

/** What a claim asks of production, before it's checked: "gets faster", "is used without errors". */
const ASKS: Record<WatchClaim['kind'], string> = {
  performance: 'Checks it gets faster in production',
  feature: 'Checks it’s used in production without errors',
  fix: 'Checks its error stops in production',
};

/** A claim's line under its title: before → after in plain words, or why it can't say. */
export function claimLine(c: WatchClaim): string {
  const m = c.measure;
  if (c.state === 'not_observable') return capitalize(c.detail || 'can’t be checked from what’s connected');
  if (c.state !== 'proposed' && c.state !== 'watching') return capitalize(c.detail);
  if (c.state === 'proposed' || !m) return ASKS[c.kind];
  if (c.kind === 'feature') return m.after ? `Used ${round(m.after)}× so far · no errors on its path` : 'Not seen yet';
  const before = m.before === null ? 'nothing read before' : `${withUnit(m.before, m.unit)} before`;
  const after = m.after === null ? 'no readings yet' : `${withUnit(m.after, m.unit)} so far`;
  return `${before} · ${after}`;
}

/** The claims in one sentence for the confirm card: "board query gets faster (now ~420 ms); …". */
function claimPlan(c: WatchClaim): string {
  const now = c.measure?.before;
  return now === null || now === undefined ? c.text : `${c.text} (now ~${withUnit(now, c.measure?.unit ?? '')})`;
}

/** The plan the owner approves: how it knows it's live, what it checks, and any tool it would call that isn't marked
 * read-only. */
export function planLine(w: Watch): string {
  const claims = w.claims.filter((c) => c.state !== 'not_observable').map(claimPlan);
  const broke = w.monitors.filter((m) => !m.claim).map((m) => m.title);
  const checks = [...claims, broke.length ? `no new issues (${broke.join(', ')})` : 'no new issues'];
  const asks = w.monitors.filter((m) => m.asks).map((m) => `${m.server}/${m.tool}`);
  const tools = asks.length ? ` It would call ${[...new Set(asks)].join(', ')}, not marked read-only.` : '';
  const live = w.release ? `I’ll know it’s live when ${w.release}, then check: ` : 'I’ll check: ';
  return `Watch #${w.number} to production? ${live}${checks.join('; ')}. For ${w.hours} h after release.${tools}`;
}

// What the owner is asked, said whole, and the one thing that answers it.
export const NEED: Record<WatchNeed, { line: (w: Watch) => string; action: string }> = {
  signin: {
    line: (w) => `Sign in to ${w.need?.server ?? 'it'} again: its sign-in ran out, so its checks are paused`,
    action: 'Sign in…',
  },
  connect: { line: (w) => `Connect ${w.need?.server ?? 'it'}: its checks need it to run`, action: 'Connect…' },
  confirm: { line: planLine, action: 'Approve' },
  no_signal: {
    line: (w) => `I can’t see production for ${w.repo}. Connect a log or error tool, or tell me how you check it.`,
    action: 'Tell me how…',
  },
  error: { line: (w) => `Stopped on an error: ${w.need?.detail || 'it says no more'}`, action: 'Retry' },
};

export const MONITOR_STATE: Record<MonitorState, Pill> = {
  proposed: { label: 'Proposed', tone: 'idle', icon: 'list' },
  validating: { label: 'Checking', tone: 'info', live: true, icon: 'checklist' },
  armed: { label: 'Ready', tone: 'idle', icon: 'check' },
  quiet: { label: 'Calm', tone: 'ok', icon: 'check' },
  firing: { label: 'Fired', tone: 'bad', icon: 'alert' },
  disabled: { label: 'Off', tone: 'idle', icon: 'close' },
};

export const FIX_STATE: Record<FixState, Pill> = {
  triage: { label: 'Looking into it', tone: 'info', live: true, icon: 'search' },
  drafting: { label: 'Drafting a fix', tone: 'info', live: true, icon: 'edit' },
  pr_open: { label: 'Fix opened', tone: 'info', icon: 'branch' },
  reviewed: { label: 'Fix reviewed', tone: 'info', icon: 'branch' },
  waiting_owner: { label: 'Fix ready', tone: 'warn', icon: 'branch' },
  merging: { label: 'Merging', tone: 'info', live: true, icon: 'branch' },
  merge_running: { label: 'Merging', tone: 'info', live: true, icon: 'branch' },
  merged: { label: 'Fix merged', tone: 'ok', icon: 'check' },
  dismissed: { label: 'Not this PR', tone: 'idle', icon: 'info' },
  declined: { label: 'Left unmerged', tone: 'idle', icon: 'close' },
  failed: { label: 'Fix failed', tone: 'bad', icon: 'alert' },
};

export const SIGNIN_STATE: Record<SigninState, Pill> = {
  not_connected: { label: 'Not connected', tone: 'warn', icon: 'link' },
  ok: { label: 'Signed in', tone: 'ok', icon: 'key' },
  refreshing: { label: 'Renewing', tone: 'info', live: true, icon: 'key' },
  expired: { label: 'Expired', tone: 'warn', icon: 'key' },
  needs_signin: { label: 'Sign in again', tone: 'warn', icon: 'key' },
};

const usualWords = (usual: number) => (usual >= 1 ? `usually ${round(usual)}` : usual > 0 ? 'usually under 1' : 'usually none');

/** "41 in 15 min · usually 2", or "12 in 15 min · none before release" for an error new since release. */
export function hitCounts(h: Pick<WatchHit, 'value' | 'usual' | 'minutes' | 'isNew'>): string {
  return `${round(h.value)} in ${Math.round(h.minutes)} min · ${h.isNew ? 'none before release' : usualWords(h.usual)}`;
}

/** A monitor's line, saying what its number is: "0 in the last 15 min · usually 2", "420 now · usually 410". */
export function monitorLine(m: WatchMonitor): string {
  const [prev, last] = m.points.slice(-2);
  const service = m.maybeNotThisPr ? ' · whole service · may not be this PR' : '';
  if (m.state === 'disabled') return `Off: ${m.note || 'not running'}`;
  if (m.state === 'proposed' || m.state === 'validating') return `Trying it once before it’s armed${service}`;
  if (!last) return `Runs once it’s in production${service}`;
  if (last.verdict === 'missed') return `Couldn’t read the last check${m.note ? `: ${m.note}` : ''}${service}`;
  const minutes = prev ? Math.round((last.to - prev.to) / 60) : 5;
  const now = m.op === 'value' ? `${round(last.value)} now` : `${round(last.value)} in the last ${minutes} min`;
  return `${m.state === 'firing' ? `${MONITOR_STATE.firing.label} · ` : ''}${now} · ${usualWords(last.usual)}${service}`;
}

/** What broke, against before the release: "2 new errors since release, none before", or that nothing did. */
export function issuesLine(w: Watch): string {
  const broke = w.hits.filter((h) => !h.claim);
  if (!broke.length) return w.state === 'done' ? `No new issues in ${w.hours} h after release` : 'No new issues so far';
  const fresh = broke.filter((h) => h.isNew).length;
  const rose = broke.length - fresh;
  return [fresh && `${plural(fresh, 'new error')} since release, none before`, rose && `${plural(rose, 'error')} above the usual`]
    .filter(Boolean)
    .join(' · ');
}

interface Stage {
  label: string;
  time: string;
  note?: string;
  noteTone?: 'bad' | 'warn';
  state: 'done' | 'now' | 'next' | 'warn' | 'bad';
}

const VERDICT_STAGE: Record<Verdict, Stage['state']> = { verified: 'done', partly: 'warn', failed: 'bad' };

const REVIEW: Record<Watch['pr']['review'], string> = {
  '': '',
  pending: 'review pending',
  approved: 'approved',
  changes: 'changes asked',
};
const CHECKS: Record<Watch['pr']['checks'], string> = {
  '': '',
  pending: 'checks running',
  passing: 'checks pass',
  failing: 'checks failing',
};

const OVER = new Set<WatchState>(['done', 'stopped', 'expired']);

export const NBSP = String.fromCodePoint(160); // "4 h" kept on one line

/** The PR's way to production, each stage with the time it was reached: Open → Merged → In production → Checking →
 * the verdict (or New issues while one is open). */
export function stagesOf(w: Watch, now = Date.now() / 1000): Stage[] {
  const at = (t: number) => (t ? (now - t < 86_400 ? timeOfDay(t) : ago(t, now)) : '');
  const { openedAt, mergedAt, review, checks } = w.pr;
  const merged = mergedAt > 0;
  const live = w.releasedAt > 0;
  const over = OVER.has(w.state) || (live && w.endsAt > 0 && now >= w.endsAt);
  const broke = w.hits.some((h) => !h.claim && h.fix?.state !== 'dismissed');
  const ending = w.state === 'done' && w.verdict ? VERDICT[w.verdict] : null;
  return [
    {
      label: 'Open',
      time: at(openedAt),
      state: merged ? 'done' : 'now',
      ...(!merged && {
        note: [REVIEW[review], CHECKS[checks]].filter(Boolean).join(' · '),
        ...((checks === 'failing' || review === 'changes') && { noteTone: 'bad' as const }),
      }),
    },
    { label: 'Merged', time: at(mergedAt), state: merged ? 'done' : 'next' },
    {
      label: 'In production',
      time: at(w.releasedAt),
      state: w.rollbackAt ? 'bad' : live ? 'done' : merged ? 'now' : 'next',
      ...(w.rollbackAt > 0 && { note: 'rolled back', noteTone: 'bad' as const }),
    },
    {
      label: `Checking (${w.hours}${NBSP}h)`,
      time: live && !over ? `until ${upcoming(w.endsAt, now)}` : '',
      state: over && live ? 'done' : live ? 'now' : 'next',
    },
    {
      label: ending?.label ?? (broke ? 'New issues' : 'Verdict'),
      time: ending && w.endsAt ? at(Math.min(w.endsAt, now)) : '',
      state: ending && w.verdict ? VERDICT_STAGE[w.verdict] : broke ? 'bad' : 'next',
    },
  ];
}

// The claims a finished watch names, as the verdict didn't come out clean: "Speeds up the board query: not confirmed".
const OPEN_CLAIM = new Set<ClaimState>(['not_confirmed', 'failing', 'not_observable']);
const claimShort = (c: WatchClaim) => `${capitalize(c.text)}: ${CLAIM_STATE[c.state].label.toLowerCase()}`;

/** The card's one line under its state: what is happening now and what comes next. */
export function watchLine(w: Watch, now = Date.now() / 1000): string {
  const hit = w.hits[0];
  const fix = hit?.fix;
  switch (w.state) {
    case 'mapping':
      return 'Reading what it says it does, and your connectors for how to check it';
    case 'validating':
      return `Trying ${plural(w.monitors.length, 'check')} once before anything runs`;
    case 'armed':
      return `Ready when #${w.number} merges${w.next.release ? ` · looks again ${upcoming(w.next.release, now)}` : ''}`;
    case 'waiting_release':
      return w.release ? `Live once ${w.release}` : 'Waiting for production';
    case 'watching':
      return `${issuesLine(w)} · until ${upcoming(w.endsAt, now)}`;
    case 'hit':
      return hit ? `${hit.title}: ${hitCounts(hit)}` : 'Something new broke · looking into it';
    case 'fixing':
      return fix ? `${FIX_STATE[fix.state].label}${fix.pr ? ` · #${fix.pr.number}` : ''}` : 'Drafting a fix';
    case 'paused_rollback':
      return `Rolled back ${ago(w.rollbackAt, now)} · resumes once it’s back in production`;
    case 'needs_you':
      return w.need ? NEED[w.need.kind].line(w) : 'Needs you';
    case 'done':
      return [...w.claims.filter((c) => OPEN_CLAIM.has(c.state)).map(claimShort), issuesLine(w)].join(' · ');
    case 'stopped':
    case 'expired':
      return w.why ? capitalize(w.why) : WATCH_STATE[w.state].label;
  }
}

/** Over: done, stopped or ended (the list's second group). */
export const watchOver = (w: Pick<Watch, 'state'>) => OVER.has(w.state);

/** How many asks wait on the owner: one per watch held for a need, one per fix ready to merge (as Needs you counts). */
export const watchesWaiting = (watches: Watch[]) =>
  watches.reduce(
    (n, w) => n + (w.state === 'needs_you' && w.need ? 1 : 0) + w.hits.filter((h) => h.fix?.state === 'waiting_owner').length,
    0,
  );

/** The agent page's row detail: how many are live and how many wait on the owner. */
export function watchesLine(watches: Watch[]): string {
  const live = watches.filter((w) => !watchOver(w));
  if (!live.length) return watches.length ? 'None running' : 'None yet';
  const you = watchesWaiting(live);
  return [plural(live.length, 'running', 'running'), you && `${you} need${you === 1 ? 's' : ''} you`].filter(Boolean).join(' · ');
}
