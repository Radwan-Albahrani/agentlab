// A watch driven step by step: the real runs.db, the real MCP client against a fake connector (a local process
// speaking MCP over stdio, its answers set by each test), chats that hand over what the test says, GitHub as a
// function, and the queue as a recorder.
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openRuns } from '../db/index.ts';
import type { Chats } from '../docket/chats.ts';
import { testCtx, type TestCtx } from '../testing.ts';
import * as engine from './engine.ts';
import { McpPool, TIMES } from './mcp.ts';
import * as store from './store.ts';
import { viewOf } from './view.ts';

const FAKE = `
const state = () => JSON.parse(require('node:fs').readFileSync(process.env.FAKE_STATE, 'utf8'));
let buffered = '';
const first = state();
if (first.auth) { process.stderr.write('Please authorize this client by visiting: https://auth.example.com/authorize?x\\n'); await new Promise(() => {}); }
for await (const chunk of Bun.stdin.stream()) {
  buffered += new TextDecoder().decode(chunk);
  let nl;
  while ((nl = buffered.indexOf('\\n')) !== -1) {
    const msg = JSON.parse(buffered.slice(0, nl));
    buffered = buffered.slice(nl + 1);
    if (msg.id === undefined) continue;
    const p = msg.params ?? {};
    const s = state();
    let r = {};
    if (msg.method === 'initialize') r = { protocolVersion: p.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } };
    else if (msg.method === 'tools/list') r = { tools: s.tools };
    else if (msg.method === 'tools/call') {
      require('node:fs').appendFileSync(process.env.FAKE_STATE + '.calls', JSON.stringify(p) + '\\n');
      const a = s.answers[p.name] ?? { isError: true, text: 'no such tool' };
      r = { isError: Boolean(a.isError), content: [{ type: 'text', text: a.text }] };
    }
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: r }) + '\\n');
  }
}
`;

const LOG_TOOL = {
  name: 'query_logs',
  inputSchema: {
    type: 'object',
    properties: { query: { type: 'string' }, start: { type: 'string' }, end: { type: 'string' } },
    required: ['query'],
  },
};

const csv = (n: number) => `## results.csv\n\nevent,n\npayment_failed,${n}\n`;

const MONITOR = {
  id: 'pay-errors',
  title: 'payment_failed events',
  why: 'src/pay.ts logs event=payment_failed',
  server: 'logs',
  tool: 'query_logs',
  args: {
    query: "events | where service == 'api' | summarize n = count() by event",
    start: '{{start}}',
    end: '{{end}}',
  },
  read: { format: 'csv', value: ['n'], by: ['event'], op: 'sum' },
  rule: { type: 'ratio', factor: 3, min: 5 },
};

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

interface Rig {
  ctx: TestCtx & { clock: number };
  d: engine.WatchDeps;
  jobs: {
    added: { name: string; data: Record<string, unknown>; id: string; delayMs: number }[];
    every: Map<string, number>;
  };
  sent: string[];
  handOver: (text: (file: string) => [string, unknown] | undefined) => void;
  answers: (a: Record<string, { text: string; isError?: boolean }>, extra?: Record<string, unknown>) => void;
  calls: () => Record<string, unknown>[];
  gh: Record<string, string>;
  close: () => Promise<void>;
}

let rig: Rig;

function setup(): Rig {
  const dir = mkdtempSync(join(tmpdir(), 'watch-'));
  dirs.push(dir);
  const base = testCtx();
  const ctx = Object.assign(base, { clock: 1_800_000_000 });
  ctx.now = () => ctx.clock;
  mkdirSync(ctx.paths.config, { recursive: true });
  writeFileSync(
    ctx.paths.mcpStore,
    JSON.stringify({ logs: { url: 'https://logs.example.com/mcp', header: 'Bearer t' } }),
  );
  const statePath = join(dir, 'fake.json');
  const script = join(dir, 'fake.ts');
  writeFileSync(script, FAKE);
  const answers: Rig['answers'] = (a, extra = {}) => {
    writeFileSync(statePath, JSON.stringify({ tools: [LOG_TOOL], answers: a, ...extra }));
  };
  answers({ query_logs: { text: csv(2) } });
  const mcp = new McpPool(() => ({ command: [process.execPath, script], env: { FAKE_STATE: statePath } }));
  const { db, close } = openRuns(join(dir, 'runs.db'));
  const recorded: Rig['jobs'] = { added: [], every: new Map() };
  const sent: string[] = [];
  let next: Parameters<Rig['handOver']>[0] = () => undefined;
  // the model: on each message it writes the file the test says, into the path the prompt names
  const write = (message: string) => {
    sent.push(message);
    const path = /(\/\S+\/watch-[^\s]+\/[\w.-]+\.json)/.exec(message)?.[1];
    const got = path ? next(path) : undefined;
    if (got) {
      mkdirSync(join(got[0], '..'), { recursive: true });
      writeFileSync(got[0], JSON.stringify(got[1]));
    }
  };
  const chats: Chats = {
    start: (_project, _title, message) => {
      write(message);
      return Promise.resolve({ thread: 'thread-1' });
    },
    send: (_thread, message) => {
      write(message);
      return Promise.resolve(true);
    },
    running: () => Promise.resolve(false),
    runs: () => Promise.resolve({ going: [], last: 'completed' }),
    stop: () => Promise.resolve(),
    activity: () => Promise.resolve(0),
  };
  const gh: Record<string, string> = {};
  const d: engine.WatchDeps = {
    ctx,
    db,
    chats,
    mcp,
    gh: (args) => {
      const key = Object.keys(gh).find((k) => args.join(' ').includes(k));
      return Promise.resolve(
        key === undefined ? { code: 1, out: `no fake for gh ${args.join(' ')}` } : { code: 0, out: gh[key] ?? '' },
      );
    },
    jobs: {
      add: (name, data, o = {}) => {
        recorded.added.push({ name, data, id: o.id ?? '', delayMs: o.delayMs ?? 0 });
        return Promise.resolve();
      },
      every: (key, everyMs) => {
        recorded.every.set(key, everyMs);
        return Promise.resolve();
      },
      unschedule: (key) => {
        recorded.every.delete(key);
        return Promise.resolve();
      },
      next: (key) => Promise.resolve(recorded.every.has(key) ? 1_800_000_300_000 : null),
    },
    workspace: { repos: () => Promise.resolve([]), files: () => Promise.resolve([]), about: () => '' },
    hasBot: () => false,
    pausedUntil: () => Promise.resolve(undefined),
    pollMs: 5,
  };
  return {
    ctx,
    d,
    jobs: recorded,
    sent,
    handOver: (fn) => {
      next = fn;
    },
    answers,
    calls: () => {
      try {
        return readFileSync(`${statePath}.calls`, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l) as Record<string, unknown>);
      } catch {
        return [];
      }
    },
    gh,
    close: async () => {
      await mcp.close();
      close();
    },
  };
}

const PR_OPEN = JSON.stringify({
  title: 'Retry payments',
  url: 'https://github.com/acme/api/pull/123',
  state: 'OPEN',
  mergeCommit: null,
  files: [{ path: 'src/pay.ts' }],
});
const PR_MERGED = JSON.stringify({
  title: 'Retry payments',
  url: 'https://github.com/acme/api/pull/123',
  state: 'MERGED',
  mergeCommit: { oid: 'm1' },
  files: [],
});

beforeEach(() => {
  rig = setup();
  rig.gh['pr view 123'] = PR_OPEN;
  rig.gh['pr diff 123'] = '+ log.error({ event: "payment_failed" })';
});

afterEach(async () => {
  await rig.close();
});

const job = (name: string) => rig.jobs.added.findLast((j) => j.name === name);
const refused = (p: Promise<unknown>) =>
  p.then(
    () => '',
    (e: unknown) => (e instanceof Error ? e.message : String(e)),
  );
const noop: engine.Checkpoint = () => Promise.resolve();
const notices = () => store.waitingNotices(rig.d).map((n) => [n.kind, n.text, n.buttons.map((b) => b.action)] as const);
const state = (id: string) => store.watchRow(rig.d, id)?.state;

async function armed(): Promise<string> {
  const { id } = await engine.start(rig.d, { pr: 'https://github.com/acme/api/pull/123', by: 'the owner in Slack' });
  rig.handOver((file) => [
    file,
    { monitors: [MONITOR], release: { kind: 'github-deployment' }, learned: 'service=api' },
  ]);
  await engine.explore(rig.d, { watchId: id }, noop);
  await engine.validate(rig.d, { watchId: id });
  await engine.act(rig.d, { id, action: 'confirm', by: 'the owner' });
  return id;
}

async function released(): Promise<string> {
  const id = await armed();
  rig.gh['pr view 123'] = PR_MERGED;
  rig.gh['deployments?environment=production'] = JSON.stringify([{ id: 9, sha: 'd1' }]);
  rig.gh['deployments/9/statuses'] = JSON.stringify([
    { state: 'success', created_at: new Date(rig.ctx.clock * 1000).toISOString() },
  ]);
  rig.gh['compare/m1...d1'] = 'ahead';
  await engine.release(rig.d, { watchId: id });
  await engine.baseline(rig.d, { watchId: id });
  return id;
}

describe('a PR watch', () => {
  test('started, mapped, its monitor tried with a real window, and the new repository setup confirmed once', async () => {
    const started = await engine.start(rig.d, { pr: 'acme/api#123', by: 'the owner in Slack' });
    expect([started.again, state(started.id)]).toEqual([false, 'mapping']);
    expect((await engine.start(rig.d, { pr: 'https://github.com/acme/api/pull/123', by: 'x' })).again).toBe(true);
    expect(rig.jobs.every.get(`release-${started.id}`)).toBe(10 * 60_000); // not merged: every 10 minutes
    rig.handOver((file) => [
      file,
      { monitors: [MONITOR], release: { kind: 'github-deployment' }, no_signal: ['the admin page'] },
    ]);
    await engine.explore(rig.d, { watchId: started.id }, noop);
    expect(rig.sent[0]).toContain('acme/api#123');
    expect(rig.sent[0]).toContain('> + log.error({ event: "payment_failed" })'); // the diff, quoted as data
    expect(state(started.id)).toBe('validating');
    await engine.validate(rig.d, { watchId: started.id });
    const tried = rig.calls()[0] as { name: string; arguments: Record<string, string> };
    expect([tried.name, tried.arguments['start'], tried.arguments['end']]).toEqual([
      'query_logs',
      new Date((rig.ctx.clock - 3600) * 1000).toISOString(),
      new Date(rig.ctx.clock * 1000).toISOString(),
    ]);
    expect(state(started.id)).toBe('needs_you');
    expect(notices().at(-1)).toEqual([
      'needs',
      "#123: first watch on acme/api. I'll detect its production deploys from GitHub deployments to production. Use this setup?",
      ['confirm', 'stop'],
    ]);
    expect(await engine.act(rig.d, { id: started.id, action: 'confirm', by: 'the owner' })).toBe(
      "Saved acme/api's setup.",
    );
    expect([state(started.id), store.repos(rig.ctx)['acme/api']?.confirmed]).toEqual(['armed', true]);
    const view = await viewOf(rig.d, store.watchRow(rig.d, started.id) as store.WatchRow);
    expect([view.monitors[0]?.state, view.release, view.noSignal, view.app]).toEqual([
      'armed',
      'GitHub deployments to production',
      ['the admin page'],
      '',
    ]);
  });

  test('merged and deployed: in production with a baseline, then a spike fires once, wakes triage, and the fix waits for the owner', async () => {
    const id = await released();
    const w = store.watchRow(rig.d, id) as store.WatchRow;
    expect([w.state, w.context.endsAt]).toEqual(['watching', rig.ctx.clock + 4 * 3600]);
    expect(job('watch-end')?.delayMs).toBe(4 * 3600 * 1000);
    expect(rig.jobs.every.get(`tick-${id}`)).toBe(5 * 60_000);
    expect(store.monitorsOf(rig.d, id)[0]?.baseline).toEqual({ usual: { payment_failed: 2 / 24 }, windows: 2 });

    rig.ctx.clock += 900;
    await engine.tick(rig.d, { watchId: id });
    expect([state(id), store.monitorsOf(rig.d, id)[0]?.state]).toEqual(['watching', 'quiet']);

    rig.answers({ query_logs: { text: csv(41) } });
    rig.ctx.clock += 900;
    await engine.tick(rig.d, { watchId: id });
    expect([state(id), store.monitorsOf(rig.d, id)[0]?.state]).toEqual(['hit', 'firing']);
    const hit = store.hitsOf(rig.d, id)[0] as store.HitRow;
    expect([hit.title, hit.value, hit.severe]).toEqual(['payment_failed', 41, true]);
    expect(notices().at(-1)?.[1]).toBe(
      '#123 in production: 41 × payment_failed in 15 min (usually under 1). Looking into it.',
    );
    expect(job('watch-wake')?.data).toEqual({ watchId: id, hitId: hit.id });

    rig.ctx.clock += 300;
    await engine.tick(rig.d, { watchId: id }); // the same signature again: counted, no second wake
    expect(store.hitsOf(rig.d, id).map((h) => h.total)).toEqual([82]);
    expect(rig.jobs.added.filter((j) => j.name === 'watch-wake')).toHaveLength(1);

    rig.handOver((file) => [file, { verdict: 'ours', summary: 'The retry drops the idempotency key. Payments fail.' }]);
    await engine.wake(rig.d, { watchId: id, hitId: hit.id }, noop);
    expect(rig.sent.at(-1)).toContain('> {"event":"payment_failed","n":41}'); // evidence quoted as data
    expect([state(id), store.hitRow(rig.d, hit.id)?.fixState]).toEqual(['fixing', 'drafting']);

    rig.handOver((file) => [
      file,
      { pr: { repo: 'acme/api', number: 131, url: 'https://github.com/acme/api/pull/131' } },
    ]);
    rig.gh['pr ready 131'] = '';
    await engine.fix(rig.d, { watchId: id, hitId: hit.id }, noop);
    expect(rig.sent.at(-1)).toContain('DRAFT pull request');
    expect(store.hitRow(rig.d, hit.id)?.fixState).toBe('waiting_owner');
    expect(notices().at(-1)).toEqual([
      'fix',
      'Fix for #123 is ready: https://github.com/acme/api/pull/131 (not reviewed). It fixes payment_failed. Merge it?',
      ['merge', 'decline'],
    ]);

    expect(await engine.act(rig.d, { id, action: 'merge', hit: hit.id, by: 'the owner' })).toBe('Merging.');
    expect(await refused(engine.act(rig.d, { id, action: 'merge', hit: hit.id, by: 'the owner' }))).toContain(
      'not waiting for you',
    );
    rig.gh['pr merge 131'] = '';
    await engine.merge(rig.d, { watchId: id, hitId: hit.id });
    expect([state(id), store.hitRow(rig.d, hit.id)?.fixState]).toEqual(['watching', 'merged']);

    rig.ctx.clock = (store.watchRow(rig.d, id) as store.WatchRow).context.endsAt;
    await engine.end(rig.d, { watchId: id });
    expect(state(id)).toBe('done');
    expect(notices().at(-1)?.[1]).toBe(
      '#123 ran for 4 h in production (1 monitors, 3 checks, 1 hit): payment_failed (fixed by https://github.com/acme/api/pull/131).',
    );
    expect(rig.jobs.every.has(`tick-${id}`)).toBe(false);
    expect(store.monitorsOf(rig.d, id)[0]?.context.disabled).toBe('watch_over');
  });

  test('a monitor that fails is sent back once to the same chat; still failing, the watch says nothing can see production', async () => {
    const { id } = await engine.start(rig.d, { pr: 'acme/api#123', by: 'the owner' });
    const broken = { ...MONITOR, tool: 'search' };
    rig.handOver((file) => [file, { monitors: [broken] }]);
    await engine.explore(rig.d, { watchId: id }, noop);
    await engine.validate(rig.d, { watchId: id });
    expect(rig.sent.at(-1)).toContain('pay-errors: logs has no tool search');
    expect([state(id), job('watch-explore')?.data['sent']]).toEqual(['mapping', true]);
    await engine.explore(rig.d, { watchId: id, sent: true }, noop);
    await engine.validate(rig.d, { watchId: id });
    const w = store.watchRow(rig.d, id) as store.WatchRow;
    expect([w.state, w.context.need?.kind]).toEqual(['needs_you', 'no_signal']);
    expect(notices().at(-1)?.[1]).toContain("I can't see production for acme/api.");
    expect(
      await engine.act(rig.d, {
        id,
        action: 'answer',
        text: 'We check the dashboard in the logs tool.',
        by: 'the owner',
      }),
    ).toContain('mapping it again');
    expect([state(id), job('watch-explore')?.name]).toEqual(['mapping', 'watch-explore']);
  });

  test('nothing connected sees production: the owner is asked once, never a blank failure', async () => {
    const { id } = await engine.start(rig.d, { pr: 'acme/api#123', by: 'the owner' });
    rig.handOver((file) => [file, { monitors: [], cannot_see: 'no log or error tool is connected' }]);
    await engine.explore(rig.d, { watchId: id }, noop);
    const w = store.watchRow(rig.d, id) as store.WatchRow;
    expect([w.state, w.context.need]).toEqual([
      'needs_you',
      { kind: 'no_signal', server: '', detail: 'no log or error tool is connected' },
    ]);
  });

  test('a connector whose sign-in mcp-remote cannot renew pauses the watch with a sign-in card, and its ticks show as missed', async () => {
    const id = await released();
    TIMES.connectMs = 500;
    try {
      await rig.d.mcp.close();
      rig.answers({}, { auth: true });
      rig.ctx.clock += 900;
      await engine.tick(rig.d, { watchId: id });
    } finally {
      TIMES.connectMs = 30_000;
    }
    const w = store.watchRow(rig.d, id) as store.WatchRow;
    expect([w.state, w.context.need?.kind, w.context.need?.server]).toEqual(['needs_you', 'signin', 'logs']);
    expect(store.signinOf(rig.d, 'logs').value).toBe('needs_signin');
    expect(notices().at(-1)?.[1]).toBe("#123 is paused: sign in to logs again on the hub's Accounts page.");
    const view = await viewOf(rig.d, w);
    expect([view.monitors[0]?.points.at(-1)?.verdict, view.signins.map((s) => [s.server, s.state])]).toEqual([
      'missed',
      [['logs', 'needs_signin']],
    ]);
    expect(view.signins[0]?.why).toContain('logs needs a new sign-in');
  });

  test('an OAuth sign-in near expiry is renewed through mcp-remote and stays ok', async () => {
    const id = await released();
    const url = 'https://logs.example.com/mcp';
    writeFileSync(rig.ctx.paths.mcpStore, JSON.stringify({ logs: { url, shared: true } }));
    const auth = join(rig.ctx.paths.mcpAuth, 'mcp-remote-v1');
    mkdirSync(auth, { recursive: true });
    const tokens = join(auth, `${createHash('md5').update(url).digest('hex')}_tokens.json`);
    writeFileSync(tokens, JSON.stringify({ access_token: 'a', expires_at: (rig.ctx.clock + 60) * 1000 }));
    store.moveSigninRow(rig.d, 'logs', { type: 'disconnected' });
    expect(await engine.checkSignin(rig.d, 'logs')).toBe('ok'); // connected: it was due and the probe answered
    expect(state(id)).toBe('watching');
  });

  test("stop and extend are the owner's; a stopped watch takes nothing more", async () => {
    const id = await released();
    expect(await engine.act(rig.d, { id, action: 'extend', hours: 2, by: 'the owner' })).toBe(
      'Watching #123 2 h longer.',
    );
    expect((store.watchRow(rig.d, id) as store.WatchRow).context.endsAt).toBe(rig.ctx.clock + 6 * 3600);
    expect(await refused(engine.act(rig.d, { id, action: 'extend', hours: 24, by: 'the owner' }))).toContain(
      '24 h after release',
    );
    expect(await engine.act(rig.d, { id, action: 'stop', by: 'the owner' })).toBe('Stopped watching #123.');
    expect(state(id)).toBe('stopped');
    expect(rig.jobs.every.has(`release-${id}`)).toBe(false);
    expect(await refused(engine.act(rig.d, { id, action: 'stop', by: 'the owner' }))).toContain('already over');
  });
});
