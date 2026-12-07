import type { AgentWatch as Watch } from '@agentlab/contracts/hub-agents';
import type { Tone } from '@agentlab/contracts/hub-parts';
import type {
  CheckVerdict,
  ClaimState,
  ClaimView as WatchClaim,
  FixState,
  NeedKind as WatchNeed,
  SigninState,
  Verdict,
  WatchState,
} from '@agentlab/contracts/watch';
import { ago, capitalize, named, plural, timeOfDay, upcoming } from './format';

// A PR watch's words: every card state, need, stage, claim, check verdict, fix and sign-in state has its copy here,
// keyed by the machines' own states (the card reads them as they are and never works a state out of other fields). A
// watch follows one PR to production, then checks there that it did what it said and broke nothing new.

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

/** What a check said of a claim the last time it looked. */
export const CHECK_VERDICT: Record<CheckVerdict, string> = {
  working: 'Working',
  not_working: 'Not working',
  unclear: 'Couldn’t tell',
};

/** What a claim asks of production, before it's checked: "gets faster", "is used without errors". */
const ASKS: Record<WatchClaim['kind'], string> = {
  performance: 'Checks it gets faster in production',
  feature: 'Checks it’s used in production without errors',
  fix: 'Checks its error stops in production',
};

/** A claim's line under its title: the last check's verdict and why, in its words, or why it can't say. */
export function claimLine(c: WatchClaim, now = Date.now() / 1000): string {
  if (c.state === 'not_observable') return capitalize(c.detail || 'can’t be checked from what’s connected');
  if (c.state === 'proposed') return ASKS[c.kind];
  if (c.state !== 'watching') return capitalize(c.detail);
  if (!c.verdict) return 'Waiting for its first check';
  return [CHECK_VERDICT[c.verdict], c.detail, ago(c.checkedAt, now)].filter(Boolean).join(' · ');
}

/** A model's id as people say it, kept on one line: "claude-opus-4-5" is "Opus 4.5"; any other id stays as it is. */
export function modelName(id: string): string {
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(id);
  if (!m?.[1]) return id;
  return `${capitalize(m[1])}${NBSP}${m[2] ?? ''}${m[3] ? `.${m[3]}` : ''}`;
}

/** What a confirm asks, as its chat notice does: the connectors its checks read, and any release call that isn't
 * marked read-only (its arguments are shown under it). */
export function askLine(w: Watch): string {
  const parts: string[] = [];
  if (w.plan.reads.length)
    parts.push(
      `Its checks will read ${w.plan.reads.join(', ')} with read-only tools, on a quick model, every 15 minutes at first.`,
    );
  if (w.asks.length) {
    const one = w.asks.length === 1;
    const calls = w.asks.map((a) => `${a.server}/${a.tool}`).join(', ');
    parts.push(
      `To see the release it calls ${calls}, which ${one ? 'isn’t' : 'aren’t'} marked read-only, so ${one ? 'it' : 'they'} could change data.`,
    );
  }
  return `#${w.number}’s watch asks first. ${parts.join(' ')} Allow?`;
}

/** How its scheduled checks went: "5 checks · last 2 min ago · next 14:30", or when they start. */
export function checksLine(w: Watch, now = Date.now() / 1000): string {
  const c = w.checks;
  if (!c.count && !c.missed)
    return w.releasedAt ? 'The first check runs shortly' : 'Every 15 minutes once it’s in production, then hourly';
  return [
    plural(c.count, 'check'),
    c.last ? `last ${ago(c.last, now)}` : '',
    w.next.check ? `next ${upcoming(w.next.check, now)}` : '',
  ]
    .filter(Boolean)
    .join(' · ');
}

// What the owner is asked, said whole, and the one thing that answers it.
export const NEED: Record<WatchNeed, { line: (w: Watch) => string; action: string }> = {
  signin: {
    line: (w) => `Sign in to ${w.need?.server ?? 'it'} again: its sign-in ran out, so its checks are paused`,
    action: 'Sign in…',
  },
  connect: { line: (w) => `Connect ${w.need?.server ?? 'it'}: its checks need it to run`, action: 'Connect…' },
  confirm: { line: askLine, action: 'Allow' },
  no_signal: {
    line: (w) => `I can’t see production for ${w.repo}. Connect a log or error tool, or tell me how you check it.`,
    action: 'Tell me how…',
  },
  error: { line: (w) => `Stopped on an error: ${w.need?.detail || 'it says no more'}`, action: 'Retry' },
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

/** What broke since the release ("2 new issues since release"), or that nothing did. */
export function issuesLine(w: Watch): string {
  const broke = w.hits.filter((h) => !h.claim);
  if (!broke.length) return w.state === 'done' ? `No new issues in ${w.hours} h after release` : 'No new issues so far';
  return `${plural(broke.length, 'new issue')} since release`;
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
      return 'Checking its plan can see production before anything runs';
    case 'armed':
      return `Ready when #${w.number} merges${w.next.release ? ` · looks again ${upcoming(w.next.release, now)}` : ''}`;
    case 'waiting_release':
      return w.release ? `Live once ${w.release}` : 'Waiting for production';
    case 'watching':
      return `${issuesLine(w)} · until ${upcoming(w.endsAt, now)}`;
    case 'hit':
      return hit ? `${hit.title} · looking into it` : 'Something new broke · looking into it';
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

/** The agent page's row detail: how many are live, which PRs, and how many wait on the owner. */
export function watchesLine(watches: Watch[]): string {
  const live = watches.filter((w) => !watchOver(w));
  if (!live.length) return watches.length ? 'None running' : 'None yet';
  const you = watchesWaiting(live);
  const count = `${live.length} running: ${named(live.map((w) => `#${w.number} ${w.title}`))}`;
  return [count, you && `${you} need${you === 1 ? 's' : ''} you`].filter(Boolean).join(' · ');
}
