import type { FixState, MonitorState, SigninState, Tone, Watch, WatchHit, WatchNeed, WatchState } from '../api/types';
import { ago, plural, upcoming } from './format';

// A PR watch's words: every card state, need, monitor, fix and sign-in state has its copy here, keyed by the machines'
// own states (the card reads them as they are and never works a state out of other fields).

interface Pill {
  label: string;
  tone: Exclude<Tone, ''>;
  live?: boolean;
  icon: string;
}

export const WATCH_STATE: Record<WatchState, Pill> = {
  mapping: { label: 'Mapping logs', tone: 'info', live: true, icon: 'search' },
  validating: { label: 'Checking monitors', tone: 'info', live: true, icon: 'checklist' },
  armed: { label: 'Armed', tone: 'idle', icon: 'eye' },
  waiting_release: { label: 'Waiting for release', tone: 'info', icon: 'clock' },
  watching: { label: 'Watching', tone: 'ok', live: true, icon: 'eye' },
  hit: { label: 'Something rose', tone: 'bad', live: true, icon: 'alert' },
  fixing: { label: 'Fixing', tone: 'warn', icon: 'branch' },
  paused_rollback: { label: 'Paused', tone: 'warn', icon: 'pause' },
  needs_you: { label: 'Needs you', tone: 'warn', icon: 'alert' },
  done: { label: 'Done', tone: 'ok', icon: 'check' },
  stopped: { label: 'Stopped', tone: 'idle', icon: 'close' },
  expired: { label: 'Ended', tone: 'idle', icon: 'clock' },
};

// What the owner is asked, and the one thing that answers it.
export const NEED: Record<WatchNeed, { title: (server: string, repo: string) => string; action: string }> = {
  signin: { title: (s) => `Sign in to ${s} again`, action: 'Sign in…' },
  connect: { title: (s) => `Connect ${s}`, action: 'Connect…' },
  confirm_setup: { title: () => 'Confirm how releases show', action: 'Use this setup' },
  no_signal: { title: (_s, repo) => `I can’t see production for ${repo}`, action: 'Tell me how…' },
  error: { title: () => 'Stopped on an error', action: 'Retry' },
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

function round(n: number): string {
  return n >= 10 || Number.isInteger(n) ? String(Math.round(n)) : n.toFixed(1);
}

/** "41 in 15 min · usually 2": a hit against the usual, as the agent's notices say it. */
export function hitCounts(h: Pick<WatchHit, 'value' | 'usual' | 'minutes'>): string {
  const usual = h.usual >= 1 ? `usually ${round(h.usual)}` : h.usual > 0 ? 'usually under 1' : 'usually none';
  return `${round(h.value)} in ${Math.round(h.minutes)} min · ${usual}`;
}

/** The card's one line under its state: what is happening now and what comes next. */
export function watchLine(w: Watch, now = Date.now() / 1000): string {
  const hit = w.hits[0];
  const fix = hit?.fix;
  switch (w.state) {
    case 'mapping':
      return 'Reading the PR and your connectors for what to watch';
    case 'validating':
      return `Trying ${plural(w.monitors.length, 'monitor')} once before arming`;
    case 'armed':
      return `Ready when #${w.number} merges${w.next.release ? ` · looks again ${upcoming(w.next.release, now)}` : ''}`;
    case 'waiting_release':
      return w.release ? `Merged · waiting for ${w.release}` : 'Merged · waiting for production';
    case 'watching':
      return `Nothing unusual · until ${upcoming(w.endsAt, now)}`;
    case 'hit':
      return hit ? `${hit.title}: ${hitCounts(hit)}` : 'A monitor fired · looking into it';
    case 'fixing':
      return fix ? `${FIX_STATE[fix.state].label}${fix.pr ? ` · #${fix.pr.number}` : ''}` : 'Drafting a fix';
    case 'paused_rollback':
      return `Rolled back ${ago(w.rollbackAt, now)} · resumes once it’s back in production`;
    case 'needs_you':
      return w.need ? NEED[w.need.kind].title(w.need.server, w.repo) : 'Needs you';
    case 'done':
      return w.summary || 'Nothing unusual after release';
    case 'stopped':
    case 'expired':
      return w.why ? w.why.charAt(0).toUpperCase() + w.why.slice(1) : WATCH_STATE[w.state].label;
  }
}

/** Over: done, stopped or ended (the list's second group). */
export const watchOver = (w: Pick<Watch, 'state'>) => ['done', 'stopped', 'expired'].includes(w.state);

/** How many wait on the owner: a need, or a fix ready to merge. */
export const watchesWaiting = (watches: Watch[]) =>
  watches.filter((w) => w.state === 'needs_you' || w.hits[0]?.fix?.state === 'waiting_owner').length;

/** The agent page's row detail: how many are live and how many wait on the owner. */
export function watchesLine(watches: Watch[]): string {
  const live = watches.filter((w) => !watchOver(w));
  if (!live.length) return watches.length ? 'None running' : 'None yet';
  const you = watchesWaiting(live);
  return [plural(live.length, 'running', 'running'), you && `${you} need${you === 1 ? 's' : ''} you`].filter(Boolean).join(' · ');
}
