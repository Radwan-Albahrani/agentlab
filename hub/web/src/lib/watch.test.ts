import { describe, expect, it } from 'vitest';
import type { AgentWatch as Watch } from '@agentlab/contracts/hub-agents';
import type { ClaimView as WatchClaim, HitView as WatchHit, WatchState } from '@agentlab/contracts/watch';
import {
  checksLine,
  claimLine,
  issuesLine,
  modelName,
  NBSP,
  NEED,
  askLine,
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
    models: { explore: '', look: '' },
    release: '',
    plan: { reads: [], watchFor: [] },
    asks: [],
    seen: '',
    claims: [],
    verdict: '',
    hits: [],
    checks: { thread: '', link: '', model: '', last: 0, count: 0, missed: 0, note: '' },
    signins: [],
    next: { check: null, release: null },
    budget: { wakes: 0, maxWakes: 3, fixes: 0, maxFixes: 1, reported: 0 },
    noSignal: [],
    summary: '',
    log: [],
    ...extra,
  };
}

const claim = (extra: Partial<WatchClaim>): WatchClaim => ({
  id: 'c',
  kind: 'performance',
  text: 'speeds up the board query',
  how: '',
  state: 'watching',
  verdict: '',
  checkedAt: 0,
  detail: '',
  evidence: [],
  report: '',
  ...extra,
});

const hit = (extra: Partial<WatchHit>): WatchHit => ({
  id: 'h',
  claim: '',
  isNew: true,
  title: 'TypeError',
  why: '',
  severe: false,
  evidence: [],
  models: { triage: '', fix: '' },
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

  it('says what a need asks, by kind; the confirm says what its checks read and any call not marked read-only', () => {
    const need = (kind: NonNullable<Watch['need']>['kind'], server = '') =>
      watch('needs_you', { need: { kind, server, detail: '' } });
    expect(watchLine(need('signin', 'errors'), NOW)).toBe(
      'Sign in to errors again: its sign-in ran out, so its checks are paused',
    );
    expect(watchLine(need('no_signal'), NOW)).toBe(
      'I can’t see production for acme/shop. Connect a log or error tool, or tell me how you check it.',
    );
    const reads = { ...need('confirm'), plan: { reads: ['errors', 'logs'], watchFor: [] } };
    expect(askLine(reads)).toBe(
      '#7’s watch asks first. Its checks will read errors, logs with read-only tools, on a quick model, every 15 minutes at first. Allow?',
    );
    const confirm = { ...reads, asks: [{ server: 'deploys', tool: 'run_query', args: '{"q": "x"}' }] };
    expect(askLine(confirm)).toBe(
      '#7’s watch asks first. Its checks will read errors, logs with read-only tools, on a quick model, every 15 minutes at first. To see the release it calls deploys/run_query, which isn’t marked read-only, so it could change data. Allow?',
    );
    const two = {
      ...confirm,
      plan: { reads: [], watchFor: [] },
      asks: [...confirm.asks, { server: 'ci', tool: 'runs', args: '{}' }],
    };
    expect(askLine(two)).toBe(
      '#7’s watch asks first. To see the release it calls deploys/run_query, ci/runs, which aren’t marked read-only, so they could change data. Allow?',
    );
    expect([watchLine(confirm, NOW), NEED.confirm.action]).toEqual([askLine(confirm), 'Allow']);
    expect(Object.keys(NEED)).toHaveLength(5);
  });

  it('says each claim’s last verdict and why, in the check’s words, or why it can’t', () => {
    expect(claimLine(claim({ state: 'proposed' }), NOW)).toBe('Checks it gets faster in production');
    expect(claimLine(claim({}), NOW)).toBe('Waiting for its first check');
    const checked = { checkedAt: NOW - 120, detail: 'p95 is 315 ms against 420 ms the day before' };
    expect(claimLine(claim({ verdict: 'working', ...checked }), NOW)).toBe(
      'Working · p95 is 315 ms against 420 ms the day before · 2 min ago',
    );
    expect(claimLine(claim({ verdict: 'unclear', checkedAt: NOW - 30 }), NOW)).toBe('Couldn’t tell · just now');
    expect(claimLine(claim({ state: 'not_confirmed', detail: 'no real change: 420 ms → 415 ms' }))).toBe(
      'No real change: 420 ms → 415 ms',
    );
    expect(claimLine(claim({ state: 'failing', detail: 'DrizzleQueryError on gift_cards.balance (12×)' }))).toBe(
      'DrizzleQueryError on gift_cards.balance (12×)',
    );
    expect(claimLine(claim({ state: 'not_observable' }))).toBe('Can’t be checked from what’s connected');
  });

  it('says what broke against before the release, and ends with the verdict', () => {
    expect(issuesLine(watch('watching', { hits: [hit({}), hit({ id: 'h2' })] }))).toBe('2 new issues since release');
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

  it('says how its checks went, and when they start', () => {
    expect(checksLine(watch('armed'), NOW)).toBe('Every 15 minutes once it’s in production, then hourly');
    expect(checksLine(watch('watching', { releasedAt: NOW - 60 }), NOW)).toBe('The first check runs shortly');
    const checks = { thread: 't', link: '', model: 'claude-haiku-4-5', last: NOW - 120, count: 5, missed: 1, note: '' };
    expect(checksLine(watch('watching', { releasedAt: NOW - 3600, checks, next: { check: null, release: null } }), NOW)).toBe(
      '5 checks · last 2 min ago',
    );
  });

  it('names each model as people say it, on one line', () => {
    expect(['claude-opus-4-5', 'claude-haiku-4-5-20251001', 'claude-sonnet-4', 'gpt-5-codex', ''].map(modelName)).toEqual([
      `Opus${NBSP}4.5`,
      `Haiku${NBSP}4.5`,
      `Sonnet${NBSP}4`,
      'gpt-5-codex',
      '',
    ]);
  });

  it('says who waits', () => {
    const need = { kind: 'confirm' as const, server: '', detail: '' };
    const all = [watch('watching'), watch('needs_you', { need }), watch('done')];
    expect([watchesWaiting(all), watchesLine(all), watchesLine([]), watchesLine([watch('done')])]).toEqual([
      1,
      '2 running: #7 A change +1 · 1 needs you',
      'None yet',
      'None running',
    ]);
    // a watch held on a need with a fix waiting too is two asks, as Needs you lists them
    const fix = {
      state: 'waiting_owner' as const,
      summary: '',
      pr: null,
      review: '' as const,
      reviewUrl: '',
      why: '',
      sha: '',
    };
    const both = watch('needs_you', { need, hits: [hit({ fix })] });
    expect([watchesWaiting([both]), watchesLine([both])]).toEqual([2, '1 running: #7 A change · 2 need you']);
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
