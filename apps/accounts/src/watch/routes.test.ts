// The watch routes: a companion starts watches as itself, takes only its own notices and relays only the owner's
// buttons on its own watches; a plan is approved only from outside the agent's container; the needs count.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { useContracts } from '@agentlab/contracts/fastify';
import { openRuns, watches, watchHits } from '../db/index.ts';
import { testCtx } from '../testing.ts';
import type { WatchDeps } from './engine.ts';
import { freshFix, moveFix } from './fix-machine.ts';
import { fromOutside, serveWatchBridge, serveWatchOwner } from './routes.ts';
import * as store from './store.ts';
import { freshWatch, moveWatch, restoreWatch } from './watch-machine.ts';

let app: FastifyInstance;
let d: WatchDeps;
let close: () => void;
let dir: string;

const called = (companion: string) => ({ companion, app: 'slack', channel: 'D1', thread: '17.1' });

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'watch-routes-'));
  const ctx = testCtx();
  const opened = openRuns(join(dir, 'runs.db'));
  close = opened.close;
  d = {
    ctx,
    db: opened.db,
    chats: {} as WatchDeps['chats'],
    mcp: { tools: () => Promise.resolve([]), call: () => Promise.resolve({}), close: () => Promise.resolve() },
    gh: () => Promise.resolve({ code: 1, out: 'no GitHub here' }),
    jobs: {
      add: () => Promise.resolve(),
      cancel: () => Promise.resolve(),
      every: () => Promise.resolve(),
      unschedule: () => Promise.resolve(),
      next: () => Promise.resolve(null),
    },
    workspace: { repos: () => Promise.resolve([]), files: () => Promise.resolve([]), about: () => '' },
    hasBot: () => true,
    pausedUntil: () => Promise.resolve(undefined),
    pollMs: 5,
    stopped: new AbortController().signal,
  };
  for (const [id, who] of [
    ['w-mine', 'sprout'],
    ['w-other', 'fern'],
  ] as const) {
    d.db
      .insert(watches)
      .values({
        id,
        repo: 'acme/api',
        number: 1,
        called: called(who),
        by: 'the owner',
        state: 'armed',
        context: freshWatch(4).context,
        created: 1,
        updated: 1,
      })
      .run();
    store.notify(d, id, 'started', `notice of ${id}`);
  }
  app = Fastify();
  useContracts(app);
  // where a request came from: inside the agent's container (its chats) unless the test says outside
  const outside = (req: FastifyRequest) => req.headers['x-outside'] === '1';
  app.register((scope, _o, done) => {
    serveWatchBridge(scope, d, (req) => String(req.headers['x-caller'] ?? ''), outside);
    done();
  });
  app.register((scope, _o, done) => {
    serveWatchOwner(scope, d, outside);
    done();
  });
  await app.ready();
});

afterEach(async () => {
  await app.close();
  close();
  rmSync(dir, { recursive: true, force: true });
});

const as = (who: string) => ({ 'x-caller': who, 'content-type': 'application/json' });

describe('the watch bridge', () => {
  test('a companion starts a watch only as itself', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/watch/start',
      headers: as('fern'),
      payload: { pr: 'acme/api#2', called: called('sprout') },
    });
    expect([r.statusCode, r.json()]).toEqual([403, { error: 'a companion starts watches as itself' }]);
  });

  test('it takes its own notices only', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/watch/notices', headers: as('sprout') });
    expect(r.json<{ items: { watch: string }[] }>().items.map((n) => n.watch)).toEqual(['w-mine']);
    const other = store.waitingNotices(d).find((n) => n.watchId === 'w-other');
    const taken = await app.inject({
      method: 'POST',
      url: '/api/watch/notices/taken',
      headers: as('sprout'),
      payload: { id: other?.id },
    });
    expect(taken.statusCode).toBe(403);
  });

  test("it relays the owner's buttons on its own watches, nothing else", async () => {
    const answer = await app.inject({
      method: 'POST',
      url: '/api/watch/act',
      headers: as('sprout'),
      payload: { id: 'w-mine', action: 'answer', text: 'x' },
    });
    expect([answer.statusCode, answer.json()]).toEqual([403, { error: 'a companion relays buttons only' }]);
    const other = await app.inject({
      method: 'POST',
      url: '/api/watch/act',
      headers: as('sprout'),
      payload: { id: 'w-other', action: 'stop' },
    });
    expect(other.statusCode).toBe(403);
    const stop = await app.inject({
      method: 'POST',
      url: '/api/watch/act',
      headers: as('sprout'),
      payload: { id: 'w-mine', action: 'stop', by: 'the owner in Slack' },
    });
    expect([stop.statusCode, store.watchRow(d, 'w-mine')?.state]).toEqual([200, 'stopped']);
  });

  test("it relays the owner's Undo of a merge on its own watch, and no other companion's", async () => {
    const fix = ['verdict', 'pr_opened', 'review_skipped', 'offered', 'merge'].reduce(
      (s, type) =>
        moveFix(
          s,
          type === 'verdict'
            ? { type, verdict: 'ours', summary: '' }
            : type === 'pr_opened'
              ? { type, pr: { repo: 'acme/api', number: 9, url: '' }, sha: 'h9' }
              : type === 'review_skipped'
                ? { type, why: '' }
                : type === 'merge'
                  ? { type, by: 'the owner' }
                  : { type: 'offered' },
        ),
      freshFix(),
    );
    for (const watchId of ['w-mine', 'w-other'])
      d.db
        .insert(watchHits)
        .values({
          id: `${watchId}/h`,
          watchId,
          monitorId: 'm',
          group: '',
          title: 'x',
          value: 1,
          usual: 0,
          minutes: 5,
          total: 1,
          link: '',
          first: 1,
          last: 1,
          fixState: fix.value,
          fixContext: fix.context,
        })
        .run();
    const undo = (who: string, id: string) =>
      app.inject({
        method: 'POST',
        url: '/api/watch/act',
        headers: as(who),
        payload: { id, action: 'undo', hit: `${id}/h` },
      });
    const other = await undo('sprout', 'w-other');
    const mine = await undo('sprout', 'w-mine');
    expect([other.statusCode, mine.statusCode, mine.json(), store.hitRow(d, 'w-mine/h')?.fixState]).toEqual([
      403,
      200,
      { message: 'Undone: nothing was merged.' },
      'waiting_owner',
    ]);
  });

  test('a watch started on the hub or in T3 is no companion’s to act on', async () => {
    d.db.update(watches).set({ called: null }).run();
    const stop = await app.inject({
      method: 'POST',
      url: '/api/watch/act',
      headers: as('sprout'),
      payload: { id: 'w-mine', action: 'stop' },
    });
    expect([stop.statusCode, store.watchRow(d, 'w-mine')?.state]).toEqual([403, 'armed']);
  });
});

describe("a watch's plan is approved only from outside the agent's container", () => {
  // held on the owner's confirm, asking for a tool not marked read-only
  const waiting = (id: string) => {
    const release = { kind: 'github-deployment' as const, environment: 'production' };
    const config = { release, hours: 4, learned: '', confirmed: false };
    const asking = moveWatch(restoreWatch('validating', freshWatch(4).context), { type: 'validated', confirm: true });
    d.db
      .update(watches)
      .set({ state: 'needs_you', context: asking.context, config, asks: ['logs/run_query'] })
      .where(eq(watches.id, id))
      .run();
  };
  const confirm = (url: string, outside: boolean, extra: Record<string, string> = {}) =>
    app.inject({
      method: 'POST',
      url,
      headers: { ...extra, 'content-type': 'application/json', ...(outside ? { 'x-outside': '1' } : {}) },
      payload: { id: 'w-mine', action: 'confirm', by: 'the owner' },
    });

  test('the owner route refuses a confirm from inside (the agent’s chats share its key); the hub’s goes through', async () => {
    waiting('w-mine');
    const inside = await confirm('/api/watches/act', false);
    expect([inside.statusCode, inside.json(), store.approvedTools(d)]).toEqual([
      403,
      { error: 'Approve a watch on the hub, or with its button in chat.' },
      [],
    ]);
    const hub = await confirm('/api/watches/act', true);
    expect([hub.statusCode, store.approvedTools(d), store.repoConfig(d, 'acme/api')?.confirmed]).toEqual([
      200,
      ['logs/run_query'],
      true,
    ]);
  });

  test("a companion's confirm button counts only from its own container", async () => {
    waiting('w-mine');
    expect((await confirm('/api/watch/act', false, { 'x-caller': 'sprout' })).statusCode).toBe(403);
    expect((await confirm('/api/watch/act', true, { 'x-caller': 'sprout' })).statusCode).toBe(200);
  });

  test('loopback and the container’s own addresses are inside; another container is outside', () => {
    const req = (remoteAddress: string) => ({ socket: { remoteAddress } }) as unknown as FastifyRequest;
    expect([
      fromOutside(req('127.0.0.1')),
      fromOutside(req('::1')),
      fromOutside(req('::ffff:127.0.0.1')),
      fromOutside(req('')),
      fromOutside(req('10.255.254.253')),
    ]).toEqual([false, false, false, false, true]);
  });
});

describe('the needs count', () => {
  test('one per watch held on the owner for a need, one per fix waiting for their Merge', async () => {
    const asking = moveWatch(restoreWatch('validating', freshWatch(4).context), { type: 'validated', confirm: true });
    d.db.update(watches).set({ state: 'needs_you', context: asking.context }).where(eq(watches.id, 'w-mine')).run();
    const r = await app.inject({ method: 'GET', url: '/api/watches/needs' });
    expect(r.json()).toEqual({ asks: 1 });
  });
});
