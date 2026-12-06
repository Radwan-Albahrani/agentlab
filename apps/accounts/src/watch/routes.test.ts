// The bridge's watch routes as a companion meets them: it starts watches as itself, takes only its own notices (and
// the owner's unrouted ones), and relays only the owner's buttons.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { useContracts } from '@agentlab/contracts/fastify';
import { openRuns, watches } from '../db/index.ts';
import { testCtx } from '../testing.ts';
import type { WatchDeps } from './engine.ts';
import { serveWatchBridge } from './routes.ts';
import * as store from './store.ts';
import { freshWatch } from './watch-machine.ts';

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
  app.register((scope, _o, done) => {
    serveWatchBridge(scope, d, (req) => String(req.headers['x-caller'] ?? ''));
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
});
