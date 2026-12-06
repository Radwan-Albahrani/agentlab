import { describe, expect, it } from 'vitest';
import type { Watch, WatchState } from '../api/types';
import { hitCounts, NEED, watchesLine, watchesWaiting, watchLine, WATCH_STATE } from './watch';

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
    expect(watchLine(need('signin', 'errors'), NOW)).toBe('Sign in to errors again');
    expect(watchLine(need('no_signal'), NOW)).toBe('I can’t see production for acme/shop');
    expect(Object.keys(NEED)).toHaveLength(5);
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
