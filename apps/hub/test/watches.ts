// The fake agent's PR watches: one in each state a watch card shows (and one of each need), for the hub's tests and
// its throwaway instance's screenshots.
import type { HitView, MonitorView, WatchView } from '@agentlab/contracts/watch';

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

function monitor(id: string, title: string, server: string, extra: Partial<MonitorView> = {}): MonitorView {
  return { id, title, why: '', server, state: 'quiet', note: '', maybeNotThisPr: false, op: 'count', points: [], ...extra };
}

function hit(id: string, extra: Partial<HitView> = {}): HitView {
  return {
    id,
    monitor: 'checkout-errors',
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
    releasedAt: 0,
    endsAt: 0,
    rollbackAt: 0,
    why: '',
    thread: `watch-thread-${id}`,
    release: 'a successful "deploy.yml" run on main',
    proposal: '',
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
      state: 'quiet',
      points: ticks(now, 2),
      why: 'src/checkout/pay.ts:88 raises PaymentDeclined',
    }),
    monitor('pay-latency', 'Payment time, p95', 'logs', { state: 'quiet', op: 'value', points: ticks(now, 420) }),
    monitor('all-errors', 'All shop errors', 'errors', {
      state: 'quiet',
      points: ticks(now, 12),
      maybeNotThisPr: true,
    }),
  ];
  const released = { releasedAt: now - 75 * 60, endsAt: now - 75 * 60 + 4 * H, lastTick: now - 140 };
  const firing = calm.map((m, i) => (i === 0 ? { ...m, state: 'firing' as const, points: ticks(now, 2, 3, 41) } : m));
  return [
    {
      ...watch('w-hit', 412, 'Retry card tokens on timeout', 'hit', now),
      ...released,
      monitors: firing,
      hits: [hit('h1', { first: now - 600, last: now - 140 })],
      budget: { wakes: 1, maxWakes: 3, fixes: 0, maxFixes: 1, reported: 0 },
    },
    {
      ...watch('w-fix', 409, 'Move tax rounding to the server', 'fixing', now),
      ...released,
      monitors: firing,
      hits: [
        hit('h2', {
          title: 'TaxMismatch on order total',
          first: now - 1800,
          last: now - 400,
          fix: {
            state: 'waiting_owner',
            summary: 'Rounding moved before the discount; totals drift by a cent.',
            pr: { repo: 'acme/shop', number: 415, url: 'https://github.com/acme/shop/pull/415' },
            review: 'approve',
            reviewUrl: 'https://github.com/acme/shop/pull/415#pullrequestreview-1',
            why: '',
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
      release: '',
      proposal: 'a GitHub deployment to "production"',
      need: { kind: 'confirm_setup', server: '', detail: '' },
      monitors: calm.map((m) => ({ ...m, state: 'armed' as const, points: [] })),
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
      ...watch('w-watching', 400, 'Lazy-load reviews', 'watching', now),
      ...released,
      monitors: calm,
      next: { tick: now + 160, release: null },
    },
    {
      ...watch('w-rollback', 399, 'Bigger image cache', 'paused_rollback', now),
      ...released,
      rollbackAt: now - 600,
      monitors: calm.map((m) => ({ ...m, points: m.points.slice(0, 20) })),
    },
    {
      ...watch('w-waiting', 398, 'Gift card balance check', 'waiting_release', now),
      monitors: calm.map((m) => ({ ...m, state: 'armed' as const, points: [] })),
      next: { tick: null, release: now + 90 },
    },
    {
      ...watch('w-armed', 397, 'Order history paging', 'armed', now),
      monitors: calm.map((m) => ({ ...m, state: 'armed' as const, points: [] })),
      next: { tick: null, release: now + 480 },
    },
    { ...watch('w-mapping', 396, 'Address autocomplete', 'mapping', now), next: { tick: null, release: null } },
    {
      ...watch('w-validating', 395, 'Wishlist sharing', 'validating', now),
      monitors: calm.map((m) => ({ ...m, state: 'validating' as const, points: [] })),
    },
    {
      ...watch('w-done', 390, 'Checkout button copy', 'done', now),
      ...released,
      monitors: calm,
      created: now - 30 * H,
      summary: 'Watched 4 h after release: nothing unusual.',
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
