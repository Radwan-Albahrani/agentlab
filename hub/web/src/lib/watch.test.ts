import { describe, expect, it } from 'vitest';
import type { Watch, WatchMonitor, WatchState } from '../api/types';
import { hitCounts, monitorLine, NEED, watchesLine, watchesWaiting, watchLine, WATCH_STATE } from './watch';

const NOW = 1_800_000_000;

function watch(state: WatchState, extra: Partial<Watch> = {}): Watch {
  return {
    id: state,
    repo: 'acme/shop',
    number: 7,
    title: 'A change',
    url: '',
    by: '',
    app: '',
    state,
    need: null,
    hours: 4,
    created: NOW,
    releasedAt: 0,
    endsAt: NOW + 3600,
    rollbackAt: NOW - 600,
    why: '',
    thread: '',
    link: '',
    release: '',
    proposal: '',
    monitors: [],
    hits: [],
    signins: [],
    next: { tick: null, release: null },
    lastTick: 0,
    budget: { wakes: 0, maxWakes: 3, fixes: 0, maxFixes: 1, reported: 0 },
    noSignal: [],
    summary: '',
    log: [],
    ...extra,
  };
}

describe('a watch in words', () => {
  it('gives every state a line of its own', () => {
    const lines = (Object.keys(WATCH_STATE) as WatchState[]).map((s) => watchLine(watch(s), NOW));
    expect(lines.every(Boolean)).toBe(true);
    expect(watchLine(watch('watching'), NOW)).toMatch(/^Nothing unusual · until /);
    expect(watchLine(watch('paused_rollback'), NOW)).toBe('Rolled back 10 min ago · resumes once it’s back in production');
    expect(watchLine(watch('expired', { why: 'it was never released' }), NOW)).toBe('It was never released');
  });

  it('says what a need asks, by kind', () => {
    const need = (kind: NonNullable<Watch['need']>['kind'], server = '') =>
      watch('needs_you', { need: { kind, server, detail: '' } });
    expect(watchLine(need('signin', 'errors'), NOW)).toBe(
      'Sign in to errors again: its sign-in ran out, so its checks are paused',
    );
    expect(watchLine(need('no_signal'), NOW)).toBe(
      'I can’t see production for acme/shop. Connect a log or error tool, or tell me how you check it.',
    );
    expect(watchLine({ ...need('confirm_setup'), proposal: 'a GitHub deployment to "production"' }, NOW)).toBe(
      'Confirm how acme/shop’s releases show up: a GitHub deployment to "production"',
    );
    expect(Object.keys(NEED)).toHaveLength(5);
  });

  it('says what a monitor’s number is', () => {
    const points = (value: number, usual: number) => [
      { to: NOW - 900, value: 1, usual, verdict: 'quiet' as const },
      { to: NOW, value, usual, verdict: 'quiet' as const },
    ];
    const m = (extra: Partial<WatchMonitor>): WatchMonitor => ({
      id: 'm',
      title: 'Checkout errors',
      why: '',
      server: 'errors',
      state: 'quiet',
      note: '',
      maybeNotThisPr: false,
      op: 'count',
      points: [],
      ...extra,
    });
    expect(monitorLine(m({ points: points(0, 2) }))).toBe('0 in the last 15 min · usually 2');
    expect(monitorLine(m({ op: 'value', points: points(420, 410) }))).toBe('420 now · usually 410');
    expect(monitorLine(m({ points: points(14, 12), maybeNotThisPr: true }))).toBe(
      '14 in the last 15 min · usually 12 · whole service · may not be this PR',
    );
    expect(monitorLine(m({ state: 'armed' }))).toBe('Runs once it’s in production');
    expect(monitorLine(m({ state: 'disabled', note: 'muted by you' }))).toBe('Off: muted by you');
  });

  it('counts against the usual, and says who waits', () => {
    expect(hitCounts({ value: 41, usual: 2, minutes: 15 })).toBe('41 in 15 min · usually 2');
    expect(hitCounts({ value: 3, usual: 0.2, minutes: 5 })).toBe('3 in 5 min · usually under 1');
    const all = [watch('watching'), watch('needs_you'), watch('done')];
    expect([watchesWaiting(all), watchesLine(all), watchesLine([]), watchesLine([watch('done')])]).toEqual([
      1,
      '2 running · 1 needs you',
      'None yet',
      'None running',
    ]);
  });
});
