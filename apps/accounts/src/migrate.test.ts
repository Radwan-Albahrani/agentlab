// The first start's one-time steps on files shaped as the Python Accounts app and Docket left them.
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Queue } from 'bullmq';
import { connection, queueOf } from '@agentlab/queue';
import * as companions from './companions.ts';
import { owns } from './bridge.ts';
import { bridgedThreads, grants, openRuns } from './db/index.ts';
import { pythonDocketDb } from './db/python-fixtures.ts';
import * as migrate from './migrate.ts';
import { AGENT } from './queue.ts';
import { dig, testCtx, type TestCtx } from './testing.ts';

const socket = process.env['AGENTLAB_TEST_QUEUE'];
const NOW = 1_800_000_000;
const closers: (() => Promise<void> | void)[] = [];

afterAll(async () => {
  for (const close of closers.toReversed()) await close();
});

function put(path: string, text: string, mode = 0o600): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, { mode });
}

// As resumer.py wrote it: one record per stopped run, in each state a nudge can be in.
function pythonNudges(ctx: TestCtx): void {
  const n = (run: string, state: string, extra: Record<string, unknown> = {}) => ({
    run,
    thread: `t-${run}`,
    title: `Chat ${run}`,
    stopped: NOW - 7200,
    resets_at: NOW + 600,
    due: NOW + 660,
    state,
    at: NOW - 7200,
    tries: 0,
    note: '',
    by: 'schedule',
    ...extra,
  });
  const record = {
    r1: n('r1', 'scheduled'),
    r2: n('r2', 'failed', { tries: 3, due: NOW - 60, note: "T3 didn't take it" }),
    r3: n('r3', 'sent'),
    r4: n('r4', 'dropped'),
    r5: n('r5', 'gave_up', { tries: 5 }),
    r6: n('r6', 'scheduled', { resets_at: null, by: 'hub' }),
  };
  put(ctx.paths.oldNudges, JSON.stringify(record, null, 1));
}

describe('the resumer', () => {
  let queue: Queue;

  beforeEach(async () => {
    if (!socket) return;
    const q = queueOf(AGENT, connection(socket));
    queue = q;
    closers.push(() => q.close()); // this test's queue: `queue` is the last test's by afterAll
    await queue.obliterate({ force: true });
    // a job id recorded cancelled is never added again, and obliterate leaves that record
    await (await queue.getBackend().client).del(queue.toKey('x:cancelled'));
  });

  test.skipIf(!socket)(
    'chats still to be nudged become delayed resume jobs; the record goes to the backup',
    async () => {
      const ctx = testCtx();
      ctx.now = () => NOW;
      pythonNudges(ctx);
      const before = readFileSync(ctx.paths.oldNudges, 'utf8');
      expect(await migrate.nudgesToJobs(ctx, queue)).toBe(3);
      const jobs = await queue.getJobs(['delayed', 'waiting']);
      const byRun = Object.fromEntries(jobs.map((j) => [String(dig(j.data, 'run')), j]));
      expect(Object.keys(byRun).sort()).toEqual(['r1', 'r2', 'r6']);
      expect(byRun['r1']?.opts.delay).toBe(660_000);
      expect(byRun['r1']?.opts.attempts).toBe(5);
      expect(byRun['r1']?.data).toEqual({
        run: 'r1',
        thread: 't-r1',
        title: 'Chat r1',
        stopped: NOW - 7200,
        resetsAt: NOW + 600,
        due: NOW + 660,
        by: 'schedule',
      });
      expect(byRun['r2']?.opts.delay).toBe(0); // overdue: now
      expect(byRun['r2']?.opts.attempts).toBe(2); // the tries it had left
      expect([dig(byRun['r6']?.data, 'resetsAt'), dig(byRun['r6']?.data, 'by')]).toEqual([null, 'hub']);
      expect(existsSync(ctx.paths.oldNudges)).toBe(false);
      const kept = join(ctx.paths.state, '.pre-ts', 'nudges-to-jobs', 'nudges.json');
      expect(readFileSync(kept, 'utf8')).toBe(before);
      expect(statSync(kept).mode & 0o777).toBe(0o600);
    },
  );

  test.skipIf(!socket)('runs once: a second start adds nothing and a record nobody wrote is no error', async () => {
    const ctx = testCtx();
    ctx.now = () => NOW;
    const { db, close } = openRuns(ctx.paths.runsDb);
    closers.push(close);
    pythonNudges(ctx);
    await migrate.migrate(ctx, queue, db);
    pythonNudges(ctx); // as if the Python app had run again in between
    await migrate.migrate(ctx, queue, db);
    expect(await queue.getJobs(['delayed', 'waiting'])).toHaveLength(3);
    expect(existsSync(ctx.paths.oldNudges)).toBe(true); // left alone the second time
    const record = JSON.parse(readFileSync(join(ctx.paths.state, '.migrations.json'), 'utf8')) as object;
    expect(Object.keys(record).sort()).toEqual([
      'bridged-threads',
      'companions-from-personas',
      'grants',
      'nudges-to-jobs',
      'own-docket-tools',
    ]);
    expect(await migrate.nudgesToJobs(testCtx(), queue)).toBe(0);
  });
});

describe("the Python Docket's companion parts", () => {
  test('old personas become companions.json with each old tool as its MCP tool, plus the read tools', () => {
    const ctx = testCtx();
    const persona = {
      id: 'p1',
      name: 'Maya',
      handle: 'maya',
      role: 'triager',
      prompt: 'Keep the board tidy.',
      model: 'fast',
      tools: ['status', 'labels', 'priority', 'relations', 'comment'],
      connectors: ['linear'],
      color: '#5e6ad2',
      container: 'maya-bot',
      created: 1700000000.25,
    };
    put(ctx.paths.oldPersonas, JSON.stringify([persona, 'junk', { ...persona, id: 'p2', handle: 'bo', tools: [] }]));
    expect(migrate.companionsFromPersonas(ctx)).toBe(2);
    const text = readFileSync(ctx.paths.companions, 'utf8');
    expect(text.startsWith('[\n {\n  "id": "p1"')).toBe(true); // indented as Python wrote it
    const rows = JSON.parse(text) as { tools: string[] }[];
    expect(rows[0]).toEqual({
      ...persona,
      tools: ['search_issues', 'get_issue', 'board_info', 'update_issue', 'move_issue', 'comment', 'link_issues'],
    });
    expect(rows[1]?.tools).toEqual(['search_issues', 'get_issue', 'board_info']);
    expect(companions.find(ctx, 'maya')?.container).toBe('maya-bot');
    expect(existsSync(ctx.paths.oldPersonas)).toBe(true); // the old file stays
  });

  test('companions.json the Python Docket already made is kept as it is', () => {
    const ctx = testCtx();
    put(ctx.paths.companions, '[]\n');
    put(ctx.paths.oldPersonas, JSON.stringify([{ id: 'p1', handle: 'maya', tools: ['status'] }]));
    expect(migrate.companionsFromPersonas(ctx)).toBe(0);
    expect(readFileSync(ctx.paths.companions, 'utf8')).toBe('[]\n');
    expect(migrate.companionsFromPersonas(testCtx())).toBe(0); // neither file
  });

  test("the agent's own chats keep the Docket tools the owner chose, settings.json backed up first", () => {
    const ctx = testCtx();
    put(ctx.paths.settings, JSON.stringify({ code_mode: true }));
    put(ctx.paths.oldDocketSettings, JSON.stringify({ prefix: 'AGE', mcp_tools: ['comment', 'get_issue'], wip: 3 }));
    expect(migrate.ownTools(ctx)).toBe(true);
    expect(JSON.parse(readFileSync(ctx.paths.settings, 'utf8'))).toEqual({
      code_mode: true,
      docket_tools: ['get_issue', 'comment'],
    });
    expect(companions.ownTools(ctx)).toEqual(['get_issue', 'comment']);
    const kept = join(ctx.paths.state, '.pre-ts', 'own-docket-tools', 'settings.json');
    expect(JSON.parse(readFileSync(kept, 'utf8'))).toEqual({ code_mode: true });
    expect(statSync(kept).mode & 0o777).toBe(0o600);
    expect(migrate.ownTools(ctx)).toBe(false); // settings.json has them now
  });

  test('no choice, or one Python read as every tool, leaves settings.json alone', () => {
    for (const docket of [{ prefix: 'AGE' }, { mcp_tools: ['comment', 'merge'] }, { mcp_tools: 'all' }]) {
      const ctx = testCtx();
      put(ctx.paths.oldDocketSettings, JSON.stringify(docket));
      expect(migrate.ownTools(ctx)).toBe(false);
      expect(existsSync(ctx.paths.settings)).toBe(false);
    }
  });

  test("each companion chat's grant comes over from docket.db, which is only read", () => {
    const ctx = testCtx();
    pythonDocketDb(ctx.paths.oldDocketDb);
    const before = readFileSync(ctx.paths.oldDocketDb);
    const { db, close } = openRuns(ctx.paths.runsDb);
    closers.push(close);
    db.insert(grants).values({ thread: 't-null', companion: 'p9', at: 5 }).run(); // granted since: kept
    expect(migrate.grantsFromDocket(ctx, db)).toBe(2);
    const rows = db.select().from(grants).all();
    expect(rows.sort((a, b) => a.thread.localeCompare(b.thread))).toEqual([
      { thread: 't-maya', companion: 'p1', at: 1700000000.5 },
      { thread: 't-null', companion: 'p9', at: 5 },
    ]);
    expect(readFileSync(ctx.paths.oldDocketDb)).toEqual(before);
    expect(migrate.grantsFromDocket(testCtx(), db)).toBe(0); // no docket.db
  });

  test('a docket.db without a grants table carries nothing', () => {
    const ctx = testCtx();
    pythonDocketDb(ctx.paths.oldDocketDb, false);
    const { db, close } = openRuns(ctx.paths.runsDb);
    closers.push(close);
    expect(migrate.grantsFromDocket(ctx, db)).toBe(0);
  });
});

describe('the chats companion bots started before the bridge kept them', () => {
  test("each stays its bot's alone; one granted to another companion's record stays out", () => {
    const ctx = testCtx();
    ctx.now = () => NOW;
    const leafy = companions.save(ctx, { name: 'Leafy', handle: 'leafy', container: 'leafy' });
    const sage = companions.save(ctx, { name: 'Sage', handle: 'sage', container: 'sage' });
    const { db, close } = openRuns(ctx.paths.runsDb);
    closers.push(close);
    db.insert(grants).values({ thread: 'mcp:granted', companion: leafy.id, at: 1 }).run();
    db.insert(grants).values({ thread: 'mcp:sages', companion: sage.id, at: 1 }).run();
    db.insert(bridgedThreads).values({ thread: 'mcp:kept', companion: 'leafy', at: 2 }).run();
    const seed = { leafy: ['mcp:old', 'mcp:granted', 'mcp:sages', 'mcp:kept'], 'Not A Bot': ['mcp:x'] };
    put(ctx.paths.bridgedSeed, JSON.stringify(seed));
    expect(migrate.bridgedFromHost(ctx, db)).toBe(2);
    expect(
      db
        .select()
        .from(bridgedThreads)
        .all()
        .sort((a, b) => a.thread.localeCompare(b.thread)),
    ).toEqual([
      { thread: 'mcp:granted', companion: 'leafy', at: NOW },
      { thread: 'mcp:kept', companion: 'leafy', at: 2 },
      { thread: 'mcp:old', companion: 'leafy', at: NOW },
    ]);
    const b = { ctx, db };
    expect([owns(b, 'leafy', 'mcp:old'), owns(b, 'sage', 'mcp:old'), owns(b, 'leafy', 'mcp:x')]).toEqual([
      true,
      false,
      false,
    ]);
    expect([owns(b, 'leafy', 'mcp:sages'), owns(b, 'sage', 'mcp:sages')]).toEqual([false, true]);
    expect(migrate.bridgedFromHost(testCtx(), db)).toBe(0); // no list
  });

  test.skipIf(!socket)('taken once on start, and the list is gone after', async () => {
    const ctx = testCtx();
    const { db, close } = openRuns(ctx.paths.runsDb);
    closers.push(close);
    const queue = queueOf(AGENT, connection(socket ?? ''));
    closers.push(() => queue.close());
    put(ctx.paths.bridgedSeed, JSON.stringify({ leafy: ['mcp:old'] }));
    await migrate.migrate(ctx, queue, db);
    expect(existsSync(ctx.paths.bridgedSeed)).toBe(false);
    put(ctx.paths.bridgedSeed, JSON.stringify({ leafy: ['mcp:later'] }));
    await migrate.migrate(ctx, queue, db);
    expect(
      db
        .select()
        .from(bridgedThreads)
        .all()
        .map((r) => r.thread),
    ).toEqual(['mcp:old']);
  });
});

describe('companion bots from before records', () => {
  test('each gets its record once, named as its bot, with the read tools; one deleted after stays deleted', () => {
    const ctx = testCtx();
    put(
      ctx.paths.liveCompanions,
      JSON.stringify([{ name: 'leafy', display_name: 'Leafy', apps: ['slack'] }, { name: 'scout' }]),
    );
    companions.save(ctx, { name: 'Scout', handle: 'scout', container: 'scout' }); // has one already
    expect(migrate.botRecords(ctx, {})).toEqual(['leafy']);
    const leafy = companions.ofContainer(ctx, 'leafy');
    expect([leafy?.name, leafy?.handle, leafy?.tools]).toEqual([
      'Leafy',
      'leafy',
      ['search_issues', 'get_issue', 'board_info'],
    ]);
    companions.remove(ctx, leafy?.id ?? '');
    const did = JSON.parse(readFileSync(join(ctx.paths.state, '.migrations.json'), 'utf8')) as Record<string, string>;
    expect(migrate.botRecords(ctx, did)).toEqual([]);
    expect(companions.ofContainer(ctx, 'leafy')).toBeUndefined();
  });
});
