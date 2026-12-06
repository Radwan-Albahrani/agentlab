import { describe, expect, it } from 'vitest';
import type { Watch, WatchClaim, WatchHit, WatchMonitor, WatchState } from '../api/types';
import {
  claimLine,
  hitCounts,
  issuesLine,
  monitorLine,
  NBSP,
  NEED,
  planLine,
  stagesOf,
  watchesLine,
  watchesWaiting,
  watchLine,
  watchPill,
  WATCH_STATE,
} from './watch';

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
    pr: { openedAt: NOW - 7200, mergedAt: 0, review: 'pending', checks: 'pending' },
    releasedAt: 0,
    endsAt: NOW + 3600,
    rollbackAt: 0,
    why: '',
    thread: '',
    link: '',
    release: '',
    releaseAsks: false,
    claims: [],
    verdict: '',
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

const monitor = (extra: Partial<WatchMonitor>): WatchMonitor => ({
  id: 'm',
  title: 'Checkout errors',
  why: '',
  server: 'errors',
  tool: 'query',
  asks: false,
  claim: '',
  state: 'quiet',
  note: '',
  maybeNotThisPr: false,
  op: 'count',
  points: [],
  ...extra,
});

const claim = (extra: Partial<WatchClaim>): WatchClaim => ({
  id: 'c',
  kind: 'performance',
  text: 'speeds up the board query',
  state: 'watching',
  measure: null,
  detail: '',
  link: '',
  report: '',
  ...extra,
});

const hit = (extra: Partial<WatchHit>): WatchHit => ({
  id: 'h',
  monitor: 'm',
  claim: '',
  isNew: false,
  title: 'TypeError',
  value: 12,
  usual: 0,
  minutes: 15,
  total: 12,
  severe: false,
  link: '',
  first: NOW,
  last: NOW,
  fix: null,
  ...extra,
});

describe('a watch in words', () => {
  it('gives every state a line of its own', () => {
    const lines = (Object.keys(WATCH_STATE) as WatchState[]).map((s) => watchLine(watch(s), NOW));
    expect(lines.every(Boolean)).toBe(true);
    expect(watchLine(watch('watching'), NOW)).toMatch(/^No new issues so far · until /);
    expect(watchLine(watch('paused_rollback', { rollbackAt: NOW - 600 }), NOW)).toBe(
      'Rolled back 10 min ago · resumes once it’s back in production',
    );
    expect(watchLine(watch('expired', { why: 'it was never released' }), NOW)).toBe('It was never released');
  });

  it('says what a need asks, by kind; the confirm says the whole plan and any tool not marked read-only', () => {
    const need = (kind: NonNullable<Watch['need']>['kind'], server = '') =>
      watch('needs_you', { need: { kind, server, detail: '' } });
    expect(watchLine(need('signin', 'errors'), NOW)).toBe(
      'Sign in to errors again: its sign-in ran out, so its checks are paused',
    );
    expect(watchLine(need('no_signal'), NOW)).toBe(
      'I can’t see production for acme/shop. Connect a log or error tool, or tell me how you check it.',
    );
    const confirm = {
      ...need('confirm'),
      release: 'a GitHub deployment to production succeeds',
      claims: [
        claim({ state: 'proposed', measure: { before: 420, after: null, unit: 'ms', samples: 0 } }),
        claim({ id: 'e', kind: 'feature', text: 'rewords the email', state: 'not_observable' }),
      ],
      monitors: [monitor({ claim: 'c', server: 'logs', tool: 'run_query', asks: true }), monitor({ title: 'errors on /board' })],
    };
    expect(planLine(confirm)).toBe(
      'Watch #7 to production? I’ll know it’s live when a GitHub deployment to production succeeds, then check: speeds up the board query (now ~420 ms); no new issues (errors on /board). For 4 h after release. It would call logs/run_query, not marked read-only.',
    );
    expect(watchLine(confirm, NOW)).toBe(planLine(confirm));
    expect(Object.keys(NEED)).toHaveLength(5);
  });

  it('says each claim before → after, or why it can’t', () => {
    expect(claimLine(claim({ state: 'proposed' }))).toBe('Checks it gets faster in production');
    expect(claimLine(claim({ measure: { before: 420, after: 315, unit: 'ms', samples: 600 } }))).toBe(
      '420 ms before · 315 ms so far',
    );
    expect(claimLine(claim({ kind: 'fix', measure: { before: 14, after: null, unit: '/h', samples: 0 } }))).toBe(
      '14/h before · no readings yet',
    );
    expect(claimLine(claim({ kind: 'feature', measure: { before: null, after: 0, unit: 'uses', samples: 0 } }))).toBe(
      'Not seen yet',
    );
    expect(claimLine(claim({ state: 'not_confirmed', detail: 'no real change: 420 ms → 415 ms' }))).toBe(
      'No real change: 420 ms → 415 ms',
    );
    expect(claimLine(claim({ state: 'failing', detail: 'DrizzleQueryError on gift_cards.balance (12×)' }))).toBe(
      'DrizzleQueryError on gift_cards.balance (12×)',
    );
    expect(claimLine(claim({ state: 'not_observable' }))).toBe('Can’t be checked from what’s connected');
  });

  it('says what broke against before the release, and ends with the verdict', () => {
    expect(issuesLine(watch('watching', { hits: [hit({ isNew: true }), hit({ id: 'h2', isNew: true })] }))).toBe(
      '2 new errors since release, none before',
    );
    expect(issuesLine(watch('done'))).toBe('No new issues in 4 h after release');
    expect(issuesLine(watch('done', { hits: [hit({ claim: 'c' })] }))).toBe('No new issues in 4 h after release');
    const partly = watch('done', { verdict: 'partly', claims: [claim({ state: 'not_confirmed' })] });
    expect(watchLine(partly, NOW)).toBe('Speeds up the board query: not confirmed · No new issues in 4 h after release');
    expect([watchPill(watch('done', { verdict: 'partly' })).label, watchPill(watch('done')).label]).toEqual([
      'Partly verified',
      'Done',
    ]);
  });

  it('follows the PR to production, each stage with its time; before the merge its review and checks', () => {
    const open = stagesOf(
      watch('armed', { pr: { openedAt: NOW - 600, mergedAt: 0, review: 'approved', checks: 'failing' } }),
      NOW,
    );
    expect(open.map((s) => [s.label, s.state])).toEqual([
      ['Open', 'now'],
      ['Merged', 'next'],
      ['In production', 'next'],
      [`Checking (4${NBSP}h)`, 'next'],
      ['Verdict', 'next'],
    ]);
    expect([open[0]?.note, open[0]?.noteTone]).toEqual(['approved · checks failing', 'bad']);
    const pr = { openedAt: NOW - 9000, mergedAt: NOW - 7200, review: 'approved' as const, checks: 'passing' as const };
    const live = stagesOf(watch('hit', { pr, releasedAt: NOW - 3600, hits: [hit({})] }), NOW);
    expect(live.map((s) => s.state)).toEqual(['done', 'done', 'done', 'now', 'bad']);
    expect(live[4]?.label).toBe('New issues');
    const done = stagesOf(watch('done', { pr, releasedAt: NOW - 5 * 3600, endsAt: NOW - 3600, verdict: 'verified' }), NOW);
    expect(done.map((s) => [s.label, s.state])).toEqual([
      ['Open', 'done'],
      ['Merged', 'done'],
      ['In production', 'done'],
      [`Checking (4${NBSP}h)`, 'done'],
      ['Verified', 'done'],
    ]);
  });

  it('says what a monitor’s number is', () => {
    const points = (value: number, usual: number) => [
      { to: NOW - 900, value: 1, usual, verdict: 'quiet' as const },
      { to: NOW, value, usual, verdict: 'quiet' as const },
    ];
    expect(monitorLine(monitor({ points: points(0, 2) }))).toBe('0 in the last 15 min · usually 2');
    expect(monitorLine(monitor({ op: 'value', points: points(420, 410) }))).toBe('420 now · usually 410');
    expect(monitorLine(monitor({ points: points(14, 12), maybeNotThisPr: true }))).toBe(
      '14 in the last 15 min · usually 12 · whole service · may not be this PR',
    );
    expect(monitorLine(monitor({ state: 'armed' }))).toBe('Runs once it’s in production');
    expect(monitorLine(monitor({ state: 'disabled', note: 'muted by you' }))).toBe('Off: muted by you');
  });

  it('counts against the usual, and says who waits', () => {
    expect(hitCounts({ value: 41, usual: 2, minutes: 15, isNew: false })).toBe('41 in 15 min · usually 2');
    expect(hitCounts({ value: 3, usual: 0.2, minutes: 5, isNew: false })).toBe('3 in 5 min · usually under 1');
    expect(hitCounts({ value: 12, usual: 0, minutes: 15, isNew: true })).toBe('12 in 15 min · none before release');
    const need = { kind: 'confirm' as const, server: '', detail: '' };
    const all = [watch('watching'), watch('needs_you', { need }), watch('done')];
    expect([watchesWaiting(all), watchesLine(all), watchesLine([]), watchesLine([watch('done')])]).toEqual([
      1,
      '2 running · 1 needs you',
      'None yet',
      'None running',
    ]);
    // a watch held on a need with a fix waiting too is two asks, as Needs you lists them
    const fix = { state: 'waiting_owner' as const, summary: '', pr: null, review: '' as const, reviewUrl: '', why: '' };
    const both = watch('needs_you', { need, hits: [hit({ fix })] });
    expect([watchesWaiting([both]), watchesLine([both])]).toEqual([2, '1 running · 2 need you']);
  });

  it('draws a partly verified watch in the warning colour, apart from one that didn’t work', () => {
    const pr = { openedAt: NOW - 9000, mergedAt: NOW - 7200, review: 'approved' as const, checks: 'passing' as const };
    const ended = (verdict: 'partly' | 'failed') =>
      stagesOf(watch('done', { pr, releasedAt: NOW - 5 * 3600, endsAt: NOW - 3600, verdict }), NOW)[4];
    expect([ended('partly'), ended('failed')].map((s) => [s?.label, s?.state])).toEqual([
      ['Partly verified', 'warn'],
      ['Didn’t work', 'bad'],
    ]);
  });
});
