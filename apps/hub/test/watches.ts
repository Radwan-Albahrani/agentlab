// The fake agent's PR watches: one in each state a watch card shows (one of each need, each claim kind and state,
// each verdict), for the hub's tests and its throwaway instance's screenshots.
import type { ClaimView, HitView, MonitorView, WatchView } from '@agentlab/contracts/watch';

const H = 3600;

// 48 ticks of a monitor, calm around `usual`, the last `spike` of them at `peak`.
function ticks(now: number, usual: number, spike = 0, peak = 0): MonitorView['points'] {
  return Array.from({ length: 48 }, (_, i) => {
    const late = i >= 48 - spike;
    const wobble = usual ? Math.sin(i / 2.5) + 0.4 * Math.sin(i * 1.7) : i % 9 === 0 ? 1 : 0;
    return {
      to: now - (47 - i) * 300,
      value: late ? peak : Math.max(0, usual + wobble * Math.max(0.5, usual / 8)),
      usual,
      verdict: late ? ('fired' as const) : ('quiet' as const),
    };
  });
}

// A measure that moved after release: `before` for the first half, `after` since.
function moved(now: number, before: number, after: number): MonitorView['points'] {
  return Array.from({ length: 24 }, (_, i) => ({
    to: now - (23 - i) * 300,
    value: (i < 8 ? before : after) * (1 + 0.04 * Math.sin(i * 1.3)),
    usual: before,
    verdict: 'quiet' as const,
  }));
}

function monitor(id: string, title: string, server: string, extra: Partial<MonitorView> = {}): MonitorView {
  return {
    id,
    title,
    why: '',
    server,
    tool: 'query',
    claim: '',
    state: 'quiet',
    note: '',
    maybeNotThisPr: false,
    op: 'count',
    points: [],
    ...extra,
  };
}

function claim(id: string, kind: ClaimView['kind'], text: string, extra: Partial<ClaimView> = {}): ClaimView {
  return { id, kind, text, state: 'watching', measure: null, detail: '', link: '', report: '', ...extra };
}

function hit(id: string, extra: Partial<HitView> = {}): HitView {
  return {
    id,
    monitor: 'checkout-errors',
    claim: '',
    isNew: false,
    title: 'PaymentDeclined: card_token missing',
    value: 41,
    usual: 2,
    minutes: 15,
    total: 63,
    severe: true,
    link: 'https://errors.example.com/issues/4211',
    first: 0,
    last: 0,
    fix: null,
    ...extra,
  };
}

function watch(id: string, number: number, title: string, state: WatchView['state'], now: number): WatchView {
  return {
    id,
    repo: 'acme/shop',
    number,
    title,
    url: `https://github.com/acme/shop/pull/${number}`,
    by: 'the owner in Slack',
    app: 'slack',
    state,
    need: null,
    hours: 4,
    created: now - 2 * H,
    pr: { openedAt: now - 26 * H, mergedAt: 0, review: 'pending', checks: 'pending' },
    releasedAt: 0,
    endsAt: 0,
    rollbackAt: 0,
    why: '',
    thread: `watch-thread-${id}`,
    release: 'a “deploy.yml” run on main succeeds',
    asks: [],
    seen: '',
    claims: [],
    verdict: '',
    monitors: [],
    hits: [],
    signins: [],
    next: { tick: null, release: now + 120 },
    lastTick: 0,
    budget: { wakes: 0, maxWakes: 3, fixes: 0, maxFixes: 1, reported: 0 },
    noSignal: [],
    summary: '',
    log: [],
  };
}

export function fakeWatches(now: number): WatchView[] {
  const calm = [
    monitor('checkout-errors', 'Checkout errors', 'errors', {
      points: ticks(now, 2),
      why: 'src/checkout/pay.ts:88 raises PaymentDeclined',
    }),
    monitor('all-errors', 'All shop errors', 'errors', { points: ticks(now, 12), maybeNotThisPr: true }),
  ];
  const armed = calm.map((m) => ({ ...m, state: 'armed' as const, points: [] }));
  const merged = { mergedAt: now - 2 * H, review: 'approved' as const, checks: 'passing' as const };
  const released = {
    pr: { openedAt: now - 26 * H, ...merged },
    releasedAt: now - 75 * 60,
    endsAt: now - 75 * 60 + 4 * H,
    lastTick: now - 140,
  };
  const ended = (hoursAgo: number) => ({
    pr: {
      openedAt: now - (hoursAgo + 30) * H,
      mergedAt: now - (hoursAgo + 6) * H,
      review: 'approved' as const,
      checks: 'passing' as const,
    },
    releasedAt: now - (hoursAgo + 4) * H,
    endsAt: now - hoursAgo * H,
    created: now - (hoursAgo + 7) * H,
  });
  const firing = calm.map((m, i) => (i === 0 ? { ...m, state: 'firing' as const, points: ticks(now, 2, 3, 41) } : m));
  return [
    {
      ...watch('w-hit', 412, 'Retry card tokens on timeout', 'hit', now),
      ...released,
      claims: [
        claim('timeouts', 'fix', 'stops the card token timeouts', {
          measure: { before: 14, after: 1.2, unit: '/h', samples: 0 },
        }),
      ],
      monitors: [
        ...firing,
        monitor('timeouts', 'Card token timeouts', 'errors', { claim: 'timeouts', points: moved(now, 3.5, 0.3) }),
      ],
      hits: [hit('h1', { first: now - 600, last: now - 140, isNew: true, usual: 0 })],
      budget: { wakes: 1, maxWakes: 3, fixes: 0, maxFixes: 1, reported: 0 },
    },
    {
      ...watch('w-fix', 409, 'Gift card balance check at checkout', 'fixing', now),
      ...released,
      claims: [
        claim('balance', 'feature', 'adds the gift card balance check', {
          state: 'failing',
          measure: { before: null, after: 31, unit: 'uses', samples: 31 },
          detail: 'DrizzleQueryError on gift_cards.balance (12×)',
          link: 'https://errors.example.com/issues/4230',
        }),
      ],
      monitors: [
        ...calm,
        monitor('balance-errors', 'Gift card errors', 'errors', { claim: 'balance', points: ticks(now, 0, 4, 3) }),
      ],
      hits: [
        hit('h2', {
          claim: 'balance',
          monitor: 'balance-errors',
          title: 'adds the gift card balance check isn’t working',
          first: now - 1800,
          last: now - 400,
          fix: {
            state: 'waiting_owner',
            summary: 'The migration adding gift_cards.balance never ran in production.',
            pr: { repo: 'acme/shop', number: 415, url: 'https://github.com/acme/shop/pull/415' },
            review: 'approve',
            reviewUrl: 'https://github.com/acme/shop/pull/415#pullrequestreview-1',
            why: '',
            sha: 'c415',
          },
        }),
      ],
      budget: { wakes: 1, maxWakes: 3, fixes: 1, maxFixes: 1, reported: 0 },
    },
    {
      ...watch('w-signin', 405, 'Cache product pages for an hour', 'needs_you', now),
      ...released,
      need: { kind: 'signin', server: 'errors', detail: 'its sign-in expired' },
      monitors: calm,
      signins: [{ server: 'errors', state: 'needs_signin', why: 'errors needs a new sign-in' }],
    },
    {
      ...watch('w-connect', 404, 'New shipping rates', 'needs_you', now),
      need: { kind: 'connect', server: 'logs', detail: 'logs is not connected' },
    },
    {
      ...watch('w-confirm', 403, 'Rename the coupon field', 'needs_you', now),
      pr: { openedAt: now - 5 * H, mergedAt: 0, review: 'approved', checks: 'passing' },
      release: 'a GitHub deployment to production succeeds',
      // the one call of its plan not marked read-only, with its arguments: the confirm asks for exactly this
      asks: [
        {
          server: 'logs',
          tool: 'run_query',
          args: JSON.stringify(
            { query: "checkouts | where coupon_code != '' | count", start: '{{start}}', end: '{{end}}' },
            null,
            1,
          ),
        },
      ],
      seen: 'a403',
      need: { kind: 'confirm', server: '', detail: '' },
      claims: [
        claim('coupon-api', 'feature', 'accepts coupon_code at checkout', { state: 'proposed' }),
        claim('copy', 'feature', 'rewords the coupon email', {
          state: 'not_observable',
          detail: 'an email’s words can’t be checked from production logs',
        }),
      ],
      monitors: [
        ...armed,
        monitor('coupon-uses', 'Checkouts with a coupon', 'logs', {
          claim: 'coupon-api',
          state: 'armed',
          tool: 'run_query',
        }),
      ],
    },
    {
      ...watch('w-nosignal', 402, 'Faster search suggestions', 'needs_you', now),
      need: { kind: 'no_signal', server: '', detail: 'no connected tool lists this service' },
    },
    {
      ...watch('w-error', 401, 'Split the orders worker', 'needs_you', now),
      need: { kind: 'error', server: '', detail: 'the exploration chat ended without writing its hand-over' },
    },
    {
      ...watch('w-watching', 400, 'Speed up the board query', 'watching', now),
      ...released,
      claims: [
        claim('board', 'performance', 'speeds up the board query', {
          measure: { before: 420, after: 315, unit: 'ms', samples: 640 },
        }),
        claim('board-ok', 'feature', 'keeps the board loading for everyone', {
          state: 'confirmed',
          measure: { before: null, after: 640, unit: 'uses', samples: 640 },
          detail: 'used 640× in production, no errors on its path',
        }),
      ],
      monitors: [
        ...calm,
        monitor('board-p95', 'Board query p95', 'logs', { claim: 'board', op: 'value', points: moved(now, 420, 315) }),
      ],
      next: { tick: now + 160, release: null },
    },
    {
      ...watch('w-rollback', 399, 'Bigger image cache', 'paused_rollback', now),
      ...released,
      rollbackAt: now - 600,
      monitors: calm.map((m) => ({ ...m, points: m.points.slice(0, 20) })),
    },
    {
      ...watch('w-waiting', 398, 'Order export in the background', 'waiting_release', now),
      pr: { openedAt: now - 9 * H, ...merged },
      claims: [claim('export', 'feature', 'exports orders without a timeout', { state: 'proposed' })],
      monitors: armed,
      next: { tick: null, release: now + 90 },
    },
    {
      ...watch('w-armed', 397, 'Order history paging', 'armed', now),
      claims: [
        claim('paging', 'performance', 'loads order history faster', {
          state: 'proposed',
          measure: { before: 380, after: null, unit: 'ms', samples: 0 },
        }),
      ],
      monitors: armed,
      next: { tick: null, release: now + 480 },
    },
    {
      ...watch('w-mapping', 396, 'Address autocomplete', 'mapping', now),
      pr: { openedAt: now - 3 * H, mergedAt: 0, review: 'changes', checks: 'failing' },
      next: { tick: null, release: null },
    },
    {
      ...watch('w-validating', 395, 'Wishlist sharing', 'validating', now),
      monitors: calm.map((m) => ({ ...m, state: 'validating' as const, points: [] })),
    },
    {
      ...watch('w-done', 390, 'Checkout button copy', 'done', now),
      ...ended(26),
      verdict: 'verified',
      claims: [
        claim('cta', 'feature', 'shows the new checkout button', {
          state: 'confirmed',
          detail: 'used 2,140× in production, no errors on its path',
        }),
      ],
      monitors: calm,
      summary: '#390: Verified. shows the new checkout button: confirmed; no new issues in 4 h after release.',
    },
    {
      ...watch('w-partly', 389, 'Index the board query', 'done', now),
      ...ended(30),
      verdict: 'partly',
      claims: [
        claim('index', 'performance', 'speeds up the board query', {
          state: 'not_confirmed',
          measure: { before: 420, after: 415, unit: 'ms', samples: 900 },
          detail: 'no real change: 420 ms → 415 ms',
          report:
            'The new index isn’t used: the planner picks a scan on boards.updated_at. Follow-up: add the composite index.',
        }),
      ],
      monitors: calm,
    },
    {
      ...watch('w-failed', 387, 'Drop the legacy price column', 'done', now),
      ...ended(44),
      verdict: 'failed',
      claims: [],
      monitors: calm,
      hits: [
        hit('h9', {
          title: 'DrizzleQueryError: column "price_legacy" does not exist',
          isNew: true,
          usual: 0,
          value: 12,
        }),
      ],
    },
    {
      ...watch('w-stopped', 388, 'Remove the old banner', 'stopped', now),
      created: now - 50 * H,
      why: 'stopped by the owner on the hub',
    },
    {
      ...watch('w-expired', 385, 'Promo code limits', 'expired', now),
      created: now - 80 * H,
      why: 'it was never released within 3 days',
    },
  ];
}
