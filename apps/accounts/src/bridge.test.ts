import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Queue } from 'bullmq';
import Fastify, { type FastifyInstance } from 'fastify';
import { useContracts } from '@agentlab/contracts/fastify';
import { companionOf, releaseWorktrees, serveBridge } from './bridge.ts';
import * as companions from './companions.ts';
import { eq } from 'drizzle-orm';
import { bridgedThreads, handovers, openRuns, runs } from './db/index.ts';
import { Grants } from './docket/grants.ts';
import * as t3 from './t3.ts';
import { fakeT3Mcp, t3Sessions, testCtx, type FakeMcp, type TestCtx } from './testing.ts';

const stops: (() => void)[] = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

const KEY = { 'x-agent-key': 's3cret' }; // leafy's
const SAGE = { 'x-agent-key': 'sage-key' };

function companionKeys(ctx: TestCtx, keys: Record<string, string>): void {
  mkdirSync(ctx.paths.bridgeKeys, { recursive: true });
  for (const [name, key] of Object.entries(keys)) writeFileSync(join(ctx.paths.bridgeKeys, `${name}.key`), `${key}\n`);
}

async function bridged(ctx: TestCtx, mcp?: FakeMcp) {
  companionKeys(ctx, { leafy: 's3cret', sage: 'sage-key' });
  if (mcp) ctx.env.t3Mcp = mcp.url;
  t3Sessions(ctx.sh);
  const { db, close } = openRuns(join(ctx.paths.state, 'runs.db'));
  stops.push(close);
  const grants = new Grants(db);
  const added: unknown[] = [];
  const agentQueue = {
    name: 'agent',
    add: (...a: unknown[]) => Promise.resolve(added.push(a)),
    toKey: (k: string) => `agentlab:agent:${k}`,
    backend: { client: Promise.resolve({ hget: () => Promise.resolve(null) }) }, // nothing cancelled
  } as unknown as Queue;
  const app: FastifyInstance = Fastify();
  useContracts(app);
  serveBridge(app, { ctx, db, grants, agentQueue });
  await app.ready();
  stops.push(() => void app.close());
  const post = async (url: string, payload: unknown = {}, headers: Record<string, string> = KEY) => {
    const res = await app.inject({ method: 'POST', url, payload: payload as Record<string, unknown>, headers });
    return { status: res.statusCode, body: res.json<Record<string, unknown>>() };
  };
  // chats leafy started through the bridge
  const own = (...threads: string[]) => {
    for (const thread of threads) db.insert(bridgedThreads).values({ thread, companion: 'leafy', at: 1 }).run();
  };
  return { app, db, grants, post, added, own };
}

function t3Settings(ctx: TestCtx, settings: Record<string, unknown>): void {
  mkdirSync(dirname(ctx.paths.t3Settings), { recursive: true });
  writeFileSync(ctx.paths.t3Settings, JSON.stringify(settings));
}

const OPUS = { instanceId: 'claudeAgent', model: 'opus' };
const HAIKU = { instanceId: 'claudeAgent', model: 'haiku' };
const SONNET = 'claude-sonnet-5-5';

describe('the bridge', () => {
  test('runs the t3 of the running server', () => {
    const ctx = testCtx();
    const home = ctx.paths.t3Home;
    expect(t3.binary(home)).toBe('t3');
    mkdirSync(join(home, 'userdata'), { recursive: true });
    writeFileSync(join(home, 'userdata', 'server-runtime.json'), JSON.stringify({ serverVersion: '0.1.9' }));
    expect(t3.binary(home)).toBe('t3'); // that version's binary is gone
    const old = join(home, 'runtime', 'versions', '0.1.9');
    mkdirSync(old, { recursive: true });
    writeFileSync(join(old, 't3'), '#!/bin/sh\n');
    chmodSync(join(old, 't3'), 0o755);
    expect(t3.binary(home)).toBe(join(old, 't3'));
  });

  test("a companion's own key says which it is: none is off, an empty one opens nothing", () => {
    const ctx = testCtx();
    expect(companionOf(ctx, 'anything')).toBe('');
    companionKeys(ctx, { leafy: '', sage: 'sage-key' });
    writeFileSync(join(ctx.paths.bridgeKeys, 'Bad Name.key'), 'odd\n');
    expect(companionOf(ctx, '')).toBe('');
    expect(companionOf(ctx, 'sage-key')).toBe('sage');
    expect(companionOf(ctx, 'odd')).toBe('');
    expect(companionOf(ctx, 'nope')).toBe('');
  });

  test('every route needs a companion key; the shared one of before opens nothing', async () => {
    const ctx = testCtx();
    const { post, own } = await bridged(ctx);
    own('t1');
    writeFileSync(join(ctx.paths.config, 'bridge-key'), 'old-shared\n');
    for (const key of ['nope', 'old-shared', '']) {
      expect(await post('/api/t3/stop', { thread: 't1' }, { 'x-agent-key': key })).toEqual({
        status: 403,
        body: { error: 'not a companion of this agent' },
      });
    }
  });

  test("a companion reaches only the chats it started or Docket granted it, never another's or the agent's own", async () => {
    const ctx = testCtx();
    const sage = companions.save(ctx, { name: 'Sage', container: 'sage' });
    const mcp = fakeT3Mcp({});
    stops.push(mcp.stop);
    const { post, own, grants } = await bridged(ctx, mcp);
    own('leafy-chat');
    grants.grant('sage-mention', sage.id, 1);
    const refused = { status: 403, body: { error: 'not a chat this companion started' } };
    for (const [path, extra] of [
      ['/api/t3/send', { message: 'hi' }],
      ['/api/t3/respond', { message: 'yes' }],
      ['/api/t3/stop', {}],
      ['/api/t3/archive', {}],
      ['/api/t3/release', {}],
      ['/api/t3/escalate', {}],
    ] as const) {
      // leafy's chat and the owner's own chat (no record): never sage's
      expect(await post(path, { thread: 'leafy-chat', ...extra }, SAGE)).toEqual(refused);
      expect(await post(path, { thread: 'owner-chat', ...extra }, SAGE)).toEqual(refused);
      expect(await post(path, { thread: 'sage-mention', ...extra }, KEY)).toEqual(refused);
    }
    expect(mcp.calls).toEqual([]);
    expect((await post('/api/t3/archive', { thread: 'sage-mention' }, SAGE)).status).toBe(200);
    expect((await post('/api/t3/archive', { thread: 'leafy-chat' })).status).toBe(200);
  });

  test("a companion starts chats as itself only, and another's request id is not its own", async () => {
    const ctx = testCtx();
    let n = 0;
    ctx.sh.answer = (argv) => {
      if (argv[1] !== 'thread') return undefined;
      n += 1;
      return { code: 0, stdout: JSON.stringify({ threadId: `t${n}` }), stderr: '' };
    };
    const { post, db } = await bridged(ctx);
    expect(await post('/api/t3/start', { requestId: 'r1', message: 'hi', companion: 'sage' })).toEqual({
      status: 403,
      body: { error: 'a companion starts chats as itself' },
    });
    expect((await post('/api/t3/start', { requestId: 'r1', message: 'hi', companion: 'leafy' })).body).toEqual({
      threadId: 't1',
    });
    expect((await post('/api/t3/start', { requestId: 'r1', message: 'hi' }, SAGE)).body).toEqual({ threadId: 't2' });
    expect(
      db
        .select()
        .from(bridgedThreads)
        .all()
        .map((r) => [r.thread, r.companion]),
    ).toEqual([
      ['t1', 'leafy'],
      ['t2', 'sage'],
    ]);
    expect((await post('/api/t3/send', { thread: 't1', message: 'x' }, SAGE)).status).toBe(403);
  });

  test("respond reads T3's tools, and its answer, stop and archive go as T3's own app sends them", async () => {
    const mcp = fakeT3Mcp({
      t3_pending_request_list: () => ({ requestIds: ['q1'] }),
      t3_pending_request_read: () => ({ questions: [{ id: 'a' }, { id: 'b' }] }),
      'thread.stop': () => new Error('Thread t1 is gone.'),
    });
    stops.push(mcp.stop);
    const ctx = testCtx();
    const { post, own } = await bridged(ctx, mcp);
    own('t1');
    expect(await post('/api/t3/respond', { thread: 't1', message: 'yes' })).toEqual({
      status: 200,
      body: { ok: true },
    });
    expect(mcp.calls.at(-1)).toMatchObject({
      tool: 'runtime-request.respond',
      arguments: { threadId: 't1', requestId: 'q1', answers: { a: 'yes', b: 'yes' } },
    });
    const stopped = await post('/api/t3/stop', { thread: 't1' });
    expect(stopped.status).toBe(502);
    expect(String(stopped.body['error'])).toContain('Thread t1 is gone.');
    expect(mcp.calls.at(-1)).toMatchObject({ tool: 'thread.stop', arguments: { threadId: 't1' } });
    expect((await post('/api/t3/archive', { thread: 't1' })).status).toBe(200);
    expect(mcp.calls.at(-1)).toMatchObject({ tool: 'thread.archive', arguments: { threadId: 't1' } });
    // reads on an MCP token, changes on another (T3 takes an MCP token on /mcp only)
    const issued = ctx.sh.execs.filter((e) => e.argv[1] === 'auth' && e.argv[3] === 'issue');
    expect(issued.map((e) => e.argv[e.argv.indexOf('--subject') + 1])).toEqual([
      'mcp-client',
      'agentlab-accounts',
      'agentlab-accounts',
      'agentlab-accounts',
    ]);
    // each call's token is revoked straight after, in the agent's own workspace
    const revoked = ctx.sh.execs.filter((e) => e.argv[1] === 'auth' && e.argv[3] === 'revoke');
    expect(revoked).toHaveLength(4);
    expect(revoked.every((e) => e.opts.cwd === ctx.env.workspace)).toBe(true);
  });

  test('a question nobody asked is a 409', async () => {
    const mcp = fakeT3Mcp({ t3_pending_request_list: () => ({ requestIds: [] }) });
    stops.push(mcp.stop);
    const { post, own } = await bridged(testCtx(), mcp);
    own('t1');
    expect((await post('/api/t3/respond', { thread: 't1', message: 'yes' })).status).toBe(409);
  });

  test("a finished review's worktrees are dropped, even while its chat winds down", async () => {
    const ctx = testCtx();
    const review = join(ctx.paths.state, 'review');
    const lane = join(ctx.paths.state, 'lane');
    mkdirSync(review, { recursive: true });
    ctx.sh.answer = (argv, opts) => {
      if (argv[0] === 'agent-t3') {
        expect(argv.slice(1)).toEqual(['worktrees-of', 'lead']);
        // the lead still settling; the lane's checkout already gone
        return { code: 0, stdout: JSON.stringify({ [review]: null, [lane]: 1 }), stderr: '' };
      }
      expect(argv).toEqual(['agent-worktree-remove']);
      expect(opts.env?.['DISCARD']).toBe('1');
      return { code: 0, stdout: 'removed 1 worktrees: review\n', stderr: '' };
    };
    expect(await releaseWorktrees(ctx, 'lead')).toBe('removed 1 worktrees: review');
    expect(ctx.sh.execs.at(-1)?.opts.input).toBe(`${review}\n`);
  });

  test('a release does nothing when T3 cannot say, needs a chat, and is one job per chat', async () => {
    const ctx = testCtx();
    ctx.sh.answer = () => ({ code: 1, stdout: '', stderr: 'x' });
    expect(releaseWorktrees(ctx, 'lead')).rejects.toThrow('T3 could not say');
    expect(ctx.sh.execs.map((e) => e.argv)).toEqual([['agent-t3', 'worktrees-of', 'lead']]);
    const { post, added, own } = await bridged(testCtx());
    own('a:b');
    expect((await post('/api/t3/release', {})).status).toBe(400);
    expect(await post('/api/t3/release', { thread: 'a:b' })).toEqual({ status: 200, body: { releasing: 'a:b' } });
    expect(added).toEqual([['release', { thread: 'a:b' }, expect.objectContaining({ jobId: 'release-a_b' })]]);
  });

  test('a standard start runs on Sonnet at its default effort; no tier is the default model', async () => {
    const ctx = testCtx();
    t3Settings(ctx, { defaultModelSelection: OPUS, textGenerationModelSelection: HAIKU });
    ctx.sh.answer = (argv) =>
      argv[1] === 'thread' ? { code: 0, stdout: '{"threadId": "t1"}', stderr: '' } : undefined;
    const { post } = await bridged(ctx);
    expect(await post('/api/t3/start', { requestId: 'j1', project: '/p', message: 'hi', tier: 'standard' })).toEqual({
      status: 200,
      body: { threadId: 't1' },
    });
    const starts = () => ctx.sh.execs.filter((e) => e.argv[1] === 'thread').map((e) => e.argv.slice(2));
    expect(starts().at(-1)).toEqual(['start', '--json', '--provider', 'claudeAgent', '--model', SONNET, '/p', '-']);
    await post('/api/t3/start', { requestId: 'j2', project: '/p', message: 'hi' });
    expect(starts().at(-1)).toEqual(['start', '--json', '/p', '-']);
    expect(ctx.sh.execs.find((e) => e.argv[1] === 'thread')?.opts.cwd).toBe(ctx.env.workspace);
    expect((await post('/api/t3/start', { requestId: 'j3', message: 'hi', tier: 'fast' })).status).toBe(400);
    // Docket's fast chats still run on T3's quick model at low effort
    expect(t3.fastArgs(ctx)).toEqual(['--provider', 'claudeAgent', '--model', 'haiku', '--option', 'effort=low']);
  });

  test("a start can name the chat's reasoning effort, by its driver's option; xhigh is refused", async () => {
    const ctx = testCtx();
    t3Settings(ctx, { defaultModelSelection: OPUS });
    ctx.sh.answer = (argv) =>
      argv[1] === 'thread' ? { code: 0, stdout: '{"threadId": "t1"}', stderr: '' } : undefined;
    const { post } = await bridged(ctx);
    const starts = () => ctx.sh.execs.filter((e) => e.argv[1] === 'thread').map((e) => e.argv.slice(2));
    await post('/api/t3/start', { requestId: 'e1', project: '/p', message: 'hi', tier: 'standard', effort: 'low' });
    expect(starts().at(-1)).toEqual([
      'start',
      '--json',
      '--provider',
      'claudeAgent',
      '--model',
      SONNET,
      '--option',
      'effort=low',
      '/p',
      '-',
    ]);
    await post('/api/t3/start', { requestId: 'e2', project: '/p', message: 'hi', effort: 'medium' });
    expect(starts().at(-1)).toEqual([
      'start',
      '--json',
      '--provider',
      'claudeAgent',
      '--model',
      'opus',
      '--option',
      'effort=medium',
      '/p',
      '-',
    ]);
    expect((await post('/api/t3/start', { requestId: 'e3', message: 'hi', effort: 'xhigh' })).status).toBe(400);
    const instances = { work: { driver: 'codex' } };
    t3Settings(ctx, { defaultModelSelection: { instanceId: 'work', model: 'gpt' }, providerInstances: instances });
    expect(t3.defaultArgs(ctx, 'low')).toEqual([
      '--provider',
      'work',
      '--model',
      'gpt',
      '--option',
      'reasoningEffort=low',
    ]);
    expect(t3.defaultArgs(ctx)).toEqual([]);
  });

  test('Sonnet only on a Claude default that is not Sonnet already; else the default model', () => {
    const ctx = testCtx();
    const instances = {
      claudeAgent: { driver: 'claudeAgent' },
      work: { driver: 'codex' },
      mine: { driver: 'claudeAgent' },
    };
    t3Settings(ctx, { defaultModelSelection: { instanceId: 'mine', model: 'opus' }, providerInstances: instances });
    expect(t3.standardModel(ctx)).toEqual({ instanceId: 'mine', model: SONNET });
    t3Settings(ctx, { defaultModelSelection: { instanceId: 'work', model: 'gpt' }, providerInstances: instances });
    expect(t3.standardArgs(ctx)).toEqual([]);
    t3Settings(ctx, { defaultModelSelection: { instanceId: 'claudeAgent', model: SONNET } });
    expect(t3.standardArgs(ctx)).toEqual([]);
    t3Settings(ctx, {});
    expect(t3.standardArgs(ctx)).toEqual([]);
  });

  test('a start retried with its request id gets the chat the first one opened', async () => {
    const ctx = testCtx();
    let n = 0;
    ctx.sh.answer = (argv) => {
      if (argv[1] !== 'thread') return undefined;
      n += 1;
      return { code: 0, stdout: JSON.stringify({ threadId: `t${n}` }), stderr: '' };
    };
    const { post } = await bridged(ctx);
    const first = post('/api/t3/start', { requestId: 'job-7', message: 'hi' });
    const again = post('/api/t3/start', { requestId: 'job-7', message: 'hi' });
    expect([(await first).body, (await again).body]).toEqual([{ threadId: 't1' }, { threadId: 't1' }]);
    expect((await post('/api/t3/start', { requestId: 'job-7', message: 'hi' })).body).toEqual({ threadId: 't1' });
    expect((await post('/api/t3/start', { requestId: 'job-8', message: 'hi' })).body).toEqual({ threadId: 't2' });
    expect(n).toBe(2);
  });

  test("a companion bot's chat starts in its role and is granted to it", async () => {
    const ctx = testCtx();
    const maya = companions.save(ctx, { name: 'Maya', role: 'reviewer', prompt: 'Be kind.', container: 'maya-bot' });
    ctx.sh.answer = (argv) =>
      argv[1] === 'thread' ? { code: 0, stdout: '{"threadId": "t9"}', stderr: '' } : undefined;
    const { post, grants } = await bridged(ctx);
    companionKeys(ctx, { 'maya-bot': 'maya-key' });
    const MAYA = { 'x-agent-key': 'maya-key' };
    await post('/api/t3/start', { requestId: 'r1', message: 'Review #4', companion: 'maya-bot' }, MAYA);
    expect(ctx.sh.execs.find((e) => e.argv[1] === 'thread')?.opts.input).toBe(
      'You work as Maya. The owner describes your role:\nBe kind.\n\nReview #4',
    );
    expect(await grants.grantOf('t9')).toBe(maya.id);
    // a companion with no record of its own: the plain message
    await post('/api/t3/start', { requestId: 'r2', message: 'hello' });
    expect(ctx.sh.execs.findLast((e) => e.argv[1] === 'thread')?.opts.input).toBe('hello');
  });

  test("T3 timing out or refusing a start says so, and the chat isn't remembered", async () => {
    const ctx = testCtx();
    ctx.sh.answer = (argv) => (argv[1] === 'thread' ? { code: 124, stdout: '', stderr: '' } : undefined);
    const { post } = await bridged(ctx);
    expect(await post('/api/t3/start', { requestId: 'r1', message: 'x' })).toEqual({
      status: 504,
      body: { error: 't3 timed out' },
    });
    ctx.sh.answer = (argv) => (argv[1] === 'thread' ? { code: 1, stdout: '', stderr: 'db locked' } : undefined);
    const refused = await post('/api/t3/start', { requestId: 'r1', message: 'x' });
    expect([refused.status, String(refused.body['error']).endsWith('db locked')]).toEqual([502, true]);
  });

  test('no fast model on another provider, and escalate sets the default', async () => {
    const ctx = testCtx();
    t3Settings(ctx, { defaultModelSelection: OPUS, textGenerationModelSelection: { instanceId: 'codex' } });
    expect(t3.fastModel(ctx)).toBeUndefined();
    expect(t3.fastArgs(ctx)).toEqual([]);
    const mcp = fakeT3Mcp({});
    stops.push(mcp.stop);
    const { post, own } = await bridged(ctx, mcp);
    own('t1');
    expect(await post('/api/t3/escalate', { thread: 't1' })).toEqual({ status: 200, body: { ok: true } });
    expect(mcp.calls).toMatchObject([
      { tool: 'thread.model-selection.set', arguments: { threadId: 't1', modelSelection: OPUS } },
    ]);
    expect((await post('/api/t3/escalate', {})).status).toBe(400);
    t3Settings(ctx, {});
    expect(await post('/api/t3/escalate', { thread: 't1' })).toEqual({
      status: 409,
      body: { error: 'no default model' },
    });
  });

  test("triage is one quick call on the agent's own provider", async () => {
    const ctx = testCtx();
    t3Settings(ctx, { defaultModelSelection: { instanceId: 'claudeAgent', model: 'claude-opus-4' } });
    ctx.sh.answer = (argv) => (argv[0] === 'claude' ? { code: 0, stdout: ' urgent \n', stderr: '' } : undefined);
    const { post } = await bridged(ctx);
    expect(await post('/api/t3/triage', { message: 'is this urgent?' })).toEqual({
      status: 200,
      body: { text: 'urgent' },
    });
    const call = ctx.sh.execs.at(-1);
    expect(call?.argv.slice(0, 4)).toEqual(['claude', '-p', '--model', 'haiku']);
    expect([call?.opts.input, call?.opts.cwd]).toEqual(['is this urgent?', '/tmp']);
    expect(call?.argv).not.toContain('--effort');
    expect((await post('/api/t3/triage', { message: 'x'.repeat(80_001) })).status).toBe(400);
  });

  test('triage can run on Sonnet at an effort, for the sizing ladder', async () => {
    const ctx = testCtx();
    t3Settings(ctx, { defaultModelSelection: { instanceId: 'claudeAgent', model: 'claude-opus-4' } });
    ctx.sh.answer = (argv) => (argv[0] === 'claude' ? { code: 0, stdout: '{}', stderr: '' } : undefined);
    const { post } = await bridged(ctx);
    expect(await post('/api/t3/triage', { message: 'size this', model: 'standard', effort: 'medium' })).toEqual({
      status: 200,
      body: { text: '{}' },
    });
    expect(ctx.sh.execs.at(-1)?.argv.slice(0, 6)).toEqual(['claude', '-p', '--model', 'sonnet', '--effort', 'medium']);
    await post('/api/t3/triage', { message: 'size this', model: 'deep', effort: 'medium' });
    expect(ctx.sh.execs.at(-1)?.argv.slice(0, 6)).toEqual(['claude', '-p', '--model', 'opus', '--effort', 'medium']);
    expect((await post('/api/t3/triage', { message: 'x', effort: 'high' })).status).toBe(400);
  });

  test('a hand-over is offered once and answered once', async () => {
    const ctx = testCtx();
    const { app, db, post } = await bridged(ctx);
    db.insert(handovers)
      .values({
        id: 'run1-a1-r0-review',
        runId: 'run1',
        kind: 'review',
        repo: 'o/r',
        number: 4,
        state: 'open',
        created: 1,
      })
      .run();
    const listed = await app.inject({ method: 'GET', url: '/api/handovers', headers: KEY });
    expect(listed.json()).toEqual({
      items: [{ id: 'run1-a1-r0-review', kind: 'review', repo: 'o/r', number: 4, state: 'open' }],
    });
    const done = { id: 'run1-a1-r0-review', state: 'done', verdict: 'approve', summary: 'fine', url: 'u' };
    expect((await post('/api/handovers/done', done)).status).toBe(200);
    expect((await post('/api/handovers/done', { ...done, verdict: 'changes' })).status).toBe(200);
    const row = db.select().from(handovers).get();
    expect([row?.state, row?.verdict, row?.summary]).toEqual(['done', 'approve', 'fine']);
    expect((await app.inject({ method: 'GET', url: '/api/handovers', headers: KEY })).json()).toEqual({ items: [] });
  });

  test('a hand-over the companion takes is marked taken once, still offered, and answered from there', async () => {
    const ctx = testCtx();
    const { app, db, post } = await bridged(ctx);
    db.insert(handovers)
      .values({ id: 'h1', runId: 'run1', kind: 'review', repo: 'o/r', number: 4, state: 'open', created: 1 })
      .run();
    expect((await post('/api/handovers/take', { id: 'h1' })).status).toBe(200);
    const taken = db.select().from(handovers).get();
    expect(taken?.state).toBe('taken');
    expect(taken?.taken).toBeGreaterThan(1);
    // taking it again keeps the first time
    expect((await post('/api/handovers/take', { id: 'h1' })).status).toBe(200);
    expect(db.select().from(handovers).get()?.taken).toBe(taken?.taken ?? null);
    // a companion that lost its job for it finds it again
    expect((await app.inject({ method: 'GET', url: '/api/handovers', headers: KEY })).json()).toEqual({
      items: [{ id: 'h1', kind: 'review', repo: 'o/r', number: 4, state: 'taken' }],
    });
    expect((await post('/api/handovers/done', { id: 'h1', state: 'refused', problem: 'no App' })).status).toBe(200);
    expect(db.select().from(handovers).get()).toMatchObject({ state: 'refused', problem: 'no App' });
    // a refused one is never taken again, and the companion is told so: it does not review it
    const again = await post('/api/handovers/take', { id: 'h1' });
    expect(again.body).toEqual({ ok: true, taken: false });
    expect(db.select().from(handovers).get()?.state).toBe('refused');
  });

  test('a hand-over the run withdrew before the companion took it is not taken; its answer keeps the head reviewed', async () => {
    const ctx = testCtx();
    const { db, post } = await bridged(ctx);
    db.insert(handovers)
      .values({ id: 'h1', runId: 'run1', kind: 'review', repo: 'o/r', number: 4, state: 'withdrawn', created: 1 })
      .run();
    expect((await post('/api/handovers/take', { id: 'h1' })).body).toEqual({ ok: true, taken: false });
    expect(db.select().from(handovers).get()).toMatchObject({ state: 'withdrawn', taker: null });
    expect((await post('/api/handovers/take', { id: 'gone' })).body).toEqual({ ok: true, taken: false });

    db.insert(handovers)
      .values({ id: 'h2', runId: 'run1', kind: 'review', repo: 'o/r', number: 5, state: 'open', created: 1 })
      .run();
    expect((await post('/api/handovers/take', { id: 'h2' })).body).toEqual({ ok: true, taken: true });
    const done = { id: 'h2', state: 'done', verdict: 'approve', summary: 'fine', url: 'u', head: 'abc123' };
    expect((await post('/api/handovers/done', done)).status).toBe(200);
    expect(db.select().from(handovers).where(eq(handovers.id, 'h2')).get()).toMatchObject({ head: 'abc123' });
  });

  test('a hand-over left open or taken by a run that is over is withdrawn when the companion looks', async () => {
    const ctx = testCtx();
    const { app, db } = await bridged(ctx);
    const run = (runId: string, stage: string) =>
      db.insert(runs).values({ runId, dispatch: {}, saved: {}, facts: {}, stage, updated: 1 }).run();
    run('over', 'stopped');
    run('going', 'reviewing');
    db.insert(handovers)
      .values([
        { id: 'h1', runId: 'over', kind: 'review', repo: 'o/r', number: 4, state: 'taken', taker: 'leafy', created: 1 },
        { id: 'h2', runId: 'going', kind: 'review', repo: 'o/r', number: 5, state: 'open', created: 1 },
      ])
      .run();
    const listed = (await app.inject({ method: 'GET', url: '/api/handovers', headers: KEY })).json<{
      items: { id: string; state: string }[];
    }>().items;
    expect(listed.map((h) => [h.id, h.state])).toEqual([
      ['h1', 'withdrawn'],
      ['h2', 'open'],
    ]);
  });

  test('bug 6: a hand-over the run withdrew is listed as withdrawn to the companion that took it, for an hour', async () => {
    const ctx = testCtx();
    const { app, db, post } = await bridged(ctx);
    db.insert(handovers)
      .values({ id: 'h1', runId: 'run1', kind: 'review', repo: 'o/r', number: 4, state: 'open', created: 1 })
      .run();
    expect((await post('/api/handovers/take', { id: 'h1' })).status).toBe(200);
    const withdraw = (answered: number) =>
      db.update(handovers).set({ state: 'withdrawn', problem: 'the run no longer wants it', answered }).run();
    const listed = async (headers: Record<string, string>) =>
      (await app.inject({ method: 'GET', url: '/api/handovers', headers })).json<{ items: { state: string }[] }>()
        .items;
    withdraw(ctx.now());
    expect((await listed(KEY)).map((h) => h.state)).toEqual(['withdrawn']);
    expect(await listed(SAGE)).toEqual([]); // not another companion's to stop
    withdraw(ctx.now() - 3601);
    expect(await listed(KEY)).toEqual([]); // stopped long ago, or never run
  });

  test('a hand-over one companion took is no other companion to see, take or answer', async () => {
    const ctx = testCtx();
    const { app, db, post } = await bridged(ctx);
    db.insert(handovers)
      .values({ id: 'h1', runId: 'run1', kind: 'review', repo: 'o/r', number: 4, state: 'open', created: 1 })
      .run();
    expect((await post('/api/handovers/take', { id: 'h1' })).status).toBe(200);
    expect(db.select().from(handovers).get()?.taker).toBe('leafy');
    const listed = async (headers: Record<string, string>) =>
      (await app.inject({ method: 'GET', url: '/api/handovers', headers })).json<{ items: unknown[] }>().items.length;
    expect([await listed(KEY), await listed(SAGE)]).toEqual([1, 0]);
    expect((await post('/api/handovers/take', { id: 'h1' }, SAGE)).status).toBe(409);
    const done = { id: 'h1', state: 'done', verdict: 'approve', summary: 'ship it', url: '' };
    expect((await post('/api/handovers/done', done, SAGE)).status).toBe(403);
    expect(db.select().from(handovers).get()?.state).toBe('taken');
    expect((await post('/api/handovers/done', done)).status).toBe(200);
    // one taken before takers were kept is anyone's, as it was
    db.insert(handovers)
      .values({ id: 'h2', runId: 'run1', kind: 'review', repo: 'o/r', number: 5, state: 'taken', created: 1 })
      .run();
    expect(await listed(SAGE)).toBe(1);
    expect((await post('/api/handovers/done', { ...done, id: 'h2' }, SAGE)).status).toBe(200);
  });
});
