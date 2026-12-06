// A watch driven step by step: the real runs.db, the real MCP client against a fake connector (a local process
// speaking MCP over stdio, its answers set by each test), chats that hand over what the test says, GitHub as a
// function, and the queue as a recorder.
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash, generateKeyPairSync, type KeyObject } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { buttonOf, signApproval } from '@agentlab/contracts/approval';
import { ReleasedError } from '@agentlab/queue';
import { handovers, openRuns, watchHits, watchTools } from '../db/index.ts';
import type { Chats } from '../docket/chats.ts';
import { testCtx, within, type TestCtx } from '../testing.ts';
import * as engine from './engine.ts';
import * as jobs from './jobs.ts';
import type { FixContext } from './fix-machine.ts';
import { McpPool, TIMES } from './mcp.ts';
import * as prompts from './prompts.ts';
import { askKey, asksSeen } from './spec.ts';
import * as store from './store.ts';
import { viewOf } from './view.ts';
import { FIX_WAIT_S } from './watch-machine.ts';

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

const ARGS = {
  type: 'object',
  properties: { query: { type: 'string' }, start: { type: 'string' }, end: { type: 'string' } },
  required: ['query'],
};
const LOG_TOOL = { name: 'query_logs', inputSchema: ARGS, annotations: { readOnlyHint: true } };
const PLAIN_TOOL = { name: 'run_query', inputSchema: ARGS }; // not marked either way: the owner is asked
const WRITE_TOOL = { name: 'post_message', inputSchema: ARGS, annotations: { destructiveHint: true } };

const csv = (rows: Record<string, number>) =>
  `## results.csv\n\nevent,n\n${Object.entries(rows)
    .map(([k, v]) => `${k},${v}`)
    .join('\n')}\n`;

const WINDOW = { start: '{{start}}', end: '{{end}}' };
const MONITOR = {
  id: 'pay-errors',
  title: 'payment_failed events',
  why: 'src/pay.ts logs event=payment_failed',
  server: 'logs',
  tool: 'query_logs',
  args: { query: "events | where service == 'api' | summarize n = count() by event", ...WINDOW },
  read: { format: 'csv', value: ['n'], by: ['event'], op: 'sum' },
  rule: { type: 'ratio', factor: 3, min: 5 },
};
const FROM_SLACK = { companion: 'sprout', app: 'slack', channel: 'C1', thread: null };

// the hub's approval key: each rig puts its public half where Accounts reads approvers' keys
const pem = (k: KeyObject, type: 'pkcs8' | 'spki') => k.export({ type, format: 'pem' }).toString();
const HUB = generateKeyPairSync('ed25519');
const HUB_KEY = pem(HUB.privateKey, 'pkcs8');
const CHATS_KEY = pem(generateKeyPairSync('ed25519').privateKey, 'pkcs8'); // one the agent's chats made themselves

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

interface Rig {
  ctx: TestCtx & { clock: number };
  d: engine.WatchDeps;
  jobs: {
    added: { name: string; data: Record<string, unknown>; id: string; delayMs: number; fresh: boolean }[];
    cancelled: string[];
    every: Map<string, number>;
  };
  sent: string[];
  handOver: (text: (file: string) => [string, unknown] | undefined) => void;
  answers: (a: Record<string, { text: string; isError?: boolean }>, extra?: Record<string, unknown>) => void;
  calls: () => { name: string; arguments: Record<string, string> }[];
  gh: Record<string, string>;
  asked: string[];
  stopping: AbortController;
  close: () => Promise<void>;
}

let rig: Rig;

function setup(): Rig {
  const dir = mkdtempSync(join(tmpdir(), 'watch-'));
  dirs.push(dir);
  const base = testCtx({ hubDomain: 'hub.example.com' });
  dirs.push(base.env.home);
  const ctx = Object.assign(base, { clock: 1_800_000_000 });
  ctx.now = () => ctx.clock;
  mkdirSync(ctx.env.approvers, { recursive: true });
  writeFileSync(join(ctx.env.approvers, 'hub.pub'), pem(HUB.publicKey, 'spki'));
  mkdirSync(ctx.paths.config, { recursive: true });
  writeFileSync(
    ctx.paths.mcpStore,
    JSON.stringify({ logs: { url: 'https://mcp.logs.example.com/mcp', header: 'Bearer t' } }),
  );
  const statePath = join(dir, 'fake.json');
  const script = join(dir, 'fake.ts');
  writeFileSync(script, FAKE);
  const answers: Rig['answers'] = (a, extra = {}) => {
    writeFileSync(statePath, JSON.stringify({ tools: [LOG_TOOL, PLAIN_TOOL, WRITE_TOOL], answers: a, ...extra }));
  };
  answers({ query_logs: { text: csv({ payment_failed: 2 }) }, run_query: { text: csv({ payment_failed: 2 }) } });
  const mcp = new McpPool(() => ({ command: [process.execPath, script], env: { FAKE_STATE: statePath } }));
  const { db, close } = openRuns(join(dir, 'runs.db'));
  const recorded: Rig['jobs'] = { added: [], cancelled: [], every: new Map() };
  const sent: string[] = [];
  const asked: string[] = [];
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
  const stopping = new AbortController();
  const d: engine.WatchDeps = {
    ctx,
    db,
    chats,
    mcp,
    gh: (args) => {
      const line = args.join(' ');
      asked.push(line);
      const key = Object.keys(gh).find((k) => line.includes(k));
      return Promise.resolve(
        key === undefined ? { code: 1, out: `no fake for gh ${line}` } : { code: 0, out: gh[key] ?? '' },
      );
    },
    jobs: {
      add: (name, data, o = {}) => {
        recorded.added.push({ name, data, id: o.id ?? '', delayMs: o.delayMs ?? 0, fresh: o.fresh ?? false });
        return Promise.resolve();
      },
      cancel: (id) => {
        recorded.cancelled.push(id);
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
    stopped: stopping.signal,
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
          .map((l) => JSON.parse(l) as { name: string; arguments: Record<string, string> });
      } catch {
        return [];
      }
    },
    gh,
    asked,
    stopping,
    close: async () => {
      stopping.abort();
      await mcp.close();
      close();
    },
  };
}

const iso = (s: number) => new Date(s * 1000).toISOString();
const prJson = (o: Record<string, unknown>) =>
  JSON.stringify({
    title: 'Retry payments',
    url: 'https://github.com/acme/api/pull/123',
    state: 'OPEN',
    mergeCommit: null,
    files: [{ path: 'src/pay.ts' }],
    createdAt: '2027-01-14T08:00:00Z',
    mergedAt: null,
    reviewDecision: 'REVIEW_REQUIRED',
    statusCheckRollup: [{ conclusion: 'SUCCESS' }],
    author: { login: 'sam' },
    isDraft: false,
    headRefOid: 'h123',
    body: 'Retries a payment once on a timeout.',
    ...o,
  });
const PR_MERGED = () => prJson({ state: 'MERGED', mergeCommit: { oid: 'm1' }, mergedAt: '2027-01-15T08:00:00Z' });

beforeEach(() => {
  rig = setup();
  rig.gh['pr view 123'] = prJson({});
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
const row = (id: string) => store.watchRow(rig.d, id) as store.WatchRow;

// The owner's Allow, Merge or Undo as the hub signs it, of what the watch shows now (the calls, or the fix's commit).
function signed(id: string, action: 'confirm' | 'merge' | 'undo', hit = '', key = HUB_KEY): string {
  const w = row(id);
  const seen = action === 'confirm' ? asksSeen(w.repo, w.asks) : (store.hitRow(rig.d, hit)?.fixContext?.sha ?? '');
  return sign(key, { id, action, hit, seen });
}
const sign = (key: string, act: { id: string; action: string; hit?: string; seen: string }) =>
  signApproval(key, 'hub', buttonOf(act), rig.ctx.clock);

async function mapped(handover: unknown, called: typeof FROM_SLACK | null = FROM_SLACK): Promise<string> {
  const pr = 'https://github.com/acme/api/pull/123';
  const { id } = await engine.start(rig.d, { pr, by: 'the owner in Slack', called: called ?? undefined });
  rig.handOver((file) => (file.endsWith('watch.json') ? [file, handover] : undefined));
  await engine.explore(rig.d, { watchId: id }, noop);
  await engine.validate(rig.d, { watchId: id });
  return id;
}

const PLAN = { monitors: [MONITOR], release: { kind: 'github-deployment' } };

// Mapped and ready; a plan with a call not marked read-only allowed by the owner first.
async function armed(handover?: unknown) {
  const id = await mapped(handover ?? PLAN);
  if (row(id).asks.length) {
    await engine.act(rig.d, { id, action: 'confirm', by: 'the owner', approval: signed(id, 'confirm') });
    await engine.validate(rig.d, { watchId: id });
  }
  return id;
}

const RUN_QUERY = { server: 'logs', tool: 'run_query', args: MONITOR.args }; // the plain monitor's call

function deployed() {
  rig.gh['pr view 123'] = PR_MERGED();
  rig.gh['deployments?environment=production'] = JSON.stringify([{ id: 9, sha: 'd1' }]);
  rig.gh['deployments/9/statuses'] = JSON.stringify([{ state: 'success', created_at: iso(rig.ctx.clock) }]);
  rig.gh['compare/m1...d1'] = 'ahead';
}

async function released(handover?: unknown): Promise<string> {
  const id = await armed(handover);
  deployed();
  await engine.release(rig.d, { watchId: id });
  await engine.baseline(rig.d, { watchId: id });
  return id;
}

// Released, spiked, and triaged as this PR's: the watch is fixing.
async function triagedOurs(): Promise<{ id: string; hit: string }> {
  const id = await released();
  rig.answers({ query_logs: { text: csv({ payment_failed: 41 }) } });
  rig.ctx.clock += 900;
  await engine.tick(rig.d, { watchId: id });
  const hit = (store.hitsOf(rig.d, id)[0] as store.HitRow).id;
  rig.handOver((file) => [file, { verdict: 'ours', summary: 'Ours.' }]);
  await engine.wake(rig.d, { watchId: id, hitId: hit }, noop);
  return { id, hit };
}

// The fix chat hands over its draft PR #131 (the owner's, new, a draft at h131).
async function fixOpened(id: string, hit: string): Promise<void> {
  rig.gh['api user'] = 'sara-gh';
  rig.gh['pr view 131'] = prJson({
    url: 'https://github.com/acme/api/pull/131',
    author: { login: 'sara-gh' },
    isDraft: true,
    createdAt: iso(rig.ctx.clock),
    headRefOid: 'h131',
  });
  rig.gh['pr ready 131'] = '';
  rig.handOver((file) => [file, { pr: { repo: 'acme/api', number: 131, url: 'https://evil.test/131' } }]);
  await engine.fix(rig.d, { watchId: id, hitId: hit }, noop);
}

// The logs connector's sign-in lost (a tick meets its 401), and back (it answers again).
async function signinLost(id: string): Promise<void> {
  TIMES.connectMs = 500;
  try {
    await rig.d.mcp.close();
    rig.answers({}, { auth: true });
    rig.ctx.clock += 900;
    await engine.tick(rig.d, { watchId: id });
  } finally {
    TIMES.connectMs = 30_000;
  }
}

async function signedIn(): Promise<void> {
  await rig.d.mcp.close();
  rig.answers({ query_logs: { text: csv({ payment_failed: 2 }) } });
  expect(await engine.checkSignin(rig.d, 'logs')).toBe('ok');
}

// A fix waiting for the owner's Merge, with no companion to review it.
async function fixWaiting(): Promise<{ id: string; hit: string }> {
  const t = await triagedOurs();
  await fixOpened(t.id, t.hit);
  return t;
}

describe('a PR watch', () => {
  test('a step waiting on its chat lets go when the service stops, and sends the chat nothing more', async () => {
    const { id } = await engine.start(rig.d, { pr: 'acme/api#123', by: 'the owner in Slack', called: FROM_SLACK });
    rig.d.chats.running = () => Promise.resolve(true); // the chat never ends by itself
    const step = engine.explore(rig.d, { watchId: id }, noop).then(
      () => 'ended',
      (e: unknown) => (e instanceof ReleasedError ? 'let go' : String(e)),
    );
    await Bun.sleep(30);
    const sent = rig.sent.length;
    rig.stopping.abort();
    expect(await within(step, 500)).toBe('let go');
    expect([rig.sent.length, state(id)]).toEqual([sent, 'mapping']);
  });

  test('started, mapped, its read-only monitor tried with a real window, and armed with no confirm: the call approved it', async () => {
    const started = await engine.start(rig.d, { pr: 'acme/api#123', by: 'the owner in Slack', called: FROM_SLACK });
    expect([started.again, state(started.id)]).toEqual([false, 'mapping']);
    expect((await engine.start(rig.d, { pr: 'https://github.com/acme/api/pull/123', by: 'x' })).again).toBe(true);
    expect(rig.jobs.every.get(`release-${started.id}`)).toBe(10 * 60_000); // not merged: every 10 minutes
    expect(row(started.id).pr).toEqual({
      openedAt: Date.parse('2027-01-14T08:00:00Z') / 1000,
      mergedAt: 0,
      review: 'pending',
      checks: 'passing',
    });
    rig.handOver((file) => [
      file,
      { monitors: [MONITOR], release: { kind: 'github-deployment' }, no_signal: ['the admin page'] },
    ]);
    await engine.explore(rig.d, { watchId: started.id }, noop);
    expect(rig.sent[0]).toContain('acme/api#123');
    expect(rig.sent[0]).toContain('> + log.error({ event: "payment_failed" })'); // the diff, quoted as data
    expect(rig.sent[0]).toContain('> Retries a payment once on a timeout.'); // its description, for the claims
    await engine.validate(rig.d, { watchId: started.id });
    const tried = rig.calls()[0];
    expect([tried?.name, tried?.arguments['start'], tried?.arguments['end']]).toEqual([
      'query_logs',
      iso(rig.ctx.clock - 3600),
      iso(rig.ctx.clock),
    ]);
    expect([state(started.id), row(started.id).asks, notices().some((n) => n[0] === 'needs')]).toEqual([
      'armed',
      [],
      false,
    ]);
    expect(await refused(engine.act(rig.d, { id: started.id, action: 'confirm', by: 'the owner', approval: '' }))).toBe(
      'Nothing to approve.',
    );
    expect(store.repoConfig(rig.d, 'acme/api')?.release.kind).toBe('github-deployment'); // kept for the next PR
    const view = await viewOf(rig.d, row(started.id));
    expect([view.monitors[0]?.state, view.release, view.asks, view.noSignal, view.app]).toEqual([
      'armed',
      'a GitHub deployment to production succeeds',
      [],
      ['the admin page'],
      'slack',
    ]);
    // the next PR of this repository starts straight away too
    await engine.act(rig.d, { id: started.id, action: 'stop', by: 'the owner' });
    rig.gh['pr view 124'] = prJson({ title: 'Another' });
    rig.gh['pr diff 124'] = '';
    const next = await engine.start(rig.d, { pr: 'acme/api#124', by: 'the owner' });
    await engine.explore(rig.d, { watchId: next.id }, noop);
    await engine.validate(rig.d, { watchId: next.id });
    expect(state(next.id)).toBe('armed');
  });

  test('a tool not marked read-only is never called before the owner approves it; one marked destructive never', async () => {
    const plain = { ...MONITOR, id: 'plain', tool: 'run_query' };
    const writer = { ...MONITOR, id: 'writer', tool: 'post_message' };
    const { id } = await engine.start(rig.d, { pr: 'acme/api#123', by: 'the owner in Slack', called: FROM_SLACK });
    let round = 0; // the first hand-over has the destructive tool, the one after it was sent back does not
    rig.handOver((file) => [
      file,
      { monitors: round++ ? [plain] : [plain, writer], release: { kind: 'github-deployment' } },
    ]);
    await engine.explore(rig.d, { watchId: id }, noop);
    await engine.validate(rig.d, { watchId: id });
    expect(rig.sent.at(-1)).toContain('writer: logs marks post_message as one that changes things');
    await engine.explore(rig.d, { watchId: id, sent: true }, noop);
    await engine.validate(rig.d, { watchId: id });
    expect(rig.calls()).toEqual([]); // no dry run either
    expect([state(id), row(id).asks]).toEqual(['needs_you', [RUN_QUERY]]);
    expect(notices().at(-1)).toEqual([
      'needs',
      `#123's watch wants to call logs/run_query with \`${JSON.stringify(MONITOR.args)}\`. It isn’t marked read-only, so it could change data. Allow it? Details on the hub: ${engine.hubOf(rig.ctx)}`,
      ['confirm', 'stop'],
    ]);
    expect((await viewOf(rig.d, row(id))).asks).toEqual([
      { server: 'logs', tool: 'run_query', args: JSON.stringify(MONITOR.args, null, 1) },
    ]);
    await engine.act(rig.d, { id, action: 'confirm', by: 'the owner', approval: signed(id, 'confirm') });
    await engine.validate(rig.d, { watchId: id });
    expect([state(id), rig.calls().map((c) => c.name), store.approvedTools(rig.d)]).toEqual([
      'armed',
      ['run_query'],
      [{ ...RUN_QUERY, repo: 'acme/api' }],
    ]);
  });

  test('an approval binds to the exact call: the same tool with other arguments asks again', async () => {
    const plain = { ...MONITOR, id: 'plain', tool: 'run_query' };
    const id = await armed({ monitors: [plain], release: { kind: 'github-deployment' } });
    expect(state(id)).toBe('armed');
    await engine.act(rig.d, { id, action: 'stop', by: 'the owner' });
    rig.gh['pr view 124'] = prJson({ title: 'Another' });
    rig.gh['pr diff 124'] = '';
    const same = await engine.start(rig.d, { pr: 'acme/api#124', by: 'the owner' });
    rig.handOver((file) => [file, { monitors: [plain], release: { kind: 'github-deployment' } }]);
    await engine.explore(rig.d, { watchId: same.id }, noop);
    await engine.validate(rig.d, { watchId: same.id });
    expect(state(same.id)).toBe('armed'); // approved already: this exact call
    await engine.act(rig.d, { id: same.id, action: 'stop', by: 'the owner' });
    rig.gh['pr view 125'] = prJson({ title: 'A third' });
    rig.gh['pr diff 125'] = '';
    const other = await engine.start(rig.d, { pr: 'acme/api#125', by: 'the owner' });
    const wider = { ...plain, args: { ...plain.args, query: 'events | take 100000' } };
    rig.handOver((file) => [file, { monitors: [wider], release: { kind: 'github-deployment' } }]);
    await engine.explore(rig.d, { watchId: other.id }, noop);
    await engine.validate(rig.d, { watchId: other.id });
    expect([state(other.id), row(other.id).asks]).toEqual(['needs_you', [{ ...RUN_QUERY, args: wider.args }]]);
  });

  test('a tick re-reads the tool: one its server stopped marking read-only is not called, and the monitor is turned off', async () => {
    const id = await released();
    const before = rig.calls().length;
    rig.answers(
      { query_logs: { text: csv({ payment_failed: 41 }) } },
      { tools: [{ ...LOG_TOOL, annotations: {} }, PLAIN_TOOL] },
    );
    await rig.d.mcp.close(); // the server's tools listed again
    rig.ctx.clock += 900;
    await engine.tick(rig.d, { watchId: id });
    expect([rig.calls().length, store.hitsOf(rig.d, id).length]).toEqual([before, 0]);
    expect(store.monitorsOf(rig.d, id).map((m) => m.state)).toEqual(['disabled']);
  });

  test('approvals live in the Accounts app’s database: a file the chat can write approves nothing', async () => {
    writeFileSync(
      join(rig.ctx.paths.config, 'watch.json'),
      JSON.stringify({ repos: {}, tools: ['logs/run_query', 'logs/post_message'] }),
    );
    const id = await mapped({ monitors: [{ ...MONITOR, tool: 'run_query' }], release: { kind: 'github-deployment' } });
    expect([state(id), row(id).asks, rig.calls()]).toEqual(['needs_you', [RUN_QUERY], []]);
  });

  test('a release signal marked destructive is dropped after the repair round: GitHub deployments, never the tool', async () => {
    const signal = { kind: 'mcp', server: 'logs', tool: 'post_message', args: {}, rows: ['r'], sha: ['s'], at: ['a'] };
    const id = await mapped({ monitors: [MONITOR], release: signal });
    expect(rig.sent.at(-1)).toContain('the release signal: logs marks post_message as one that changes things');
    await engine.explore(rig.d, { watchId: id, sent: true }, noop); // handed over the same again
    await engine.validate(rig.d, { watchId: id });
    expect([state(id), row(id).config?.release, row(id).asks]).toEqual([
      'armed',
      { kind: 'github-deployment', environment: 'production' },
      [],
    ]);
    deployed();
    await engine.release(rig.d, { watchId: id });
    expect([state(id), [...new Set(rig.calls().map((c) => c.name))]]).toEqual(['watching', ['query_logs']]);
  });

  test('an approved release tool its server later marks destructive is not called: the repository follows GitHub deployments', async () => {
    const signal = { kind: 'mcp', server: 'logs', tool: 'run_query', args: {}, rows: ['r'], sha: ['s'], at: ['a'] };
    const id = await mapped({ monitors: [MONITOR], release: signal });
    expect(row(id).asks).toEqual([{ server: 'logs', tool: 'run_query', args: {} }]);
    await engine.act(rig.d, { id, action: 'confirm', by: 'the owner', approval: signed(id, 'confirm') });
    await engine.validate(rig.d, { watchId: id });
    rig.answers(
      { query_logs: { text: csv({ payment_failed: 2 }) } },
      { tools: [LOG_TOOL, { ...PLAIN_TOOL, annotations: { destructiveHint: true } }] },
    );
    await rig.d.mcp.close(); // the server's tools listed again
    deployed();
    await engine.release(rig.d, { watchId: id });
    expect([
      rig.calls().some((c) => c.name === 'run_query'),
      row(id).config?.release.kind,
      store.repoConfig(rig.d, 'acme/api')?.release.kind,
    ]).toEqual([false, 'github-deployment', 'github-deployment']);
    await engine.release(rig.d, { watchId: id });
    expect(state(id)).toBe('watching');
  });

  test('the release is not polled until the owner allows the call the plan asks for', async () => {
    const id = await mapped({ monitors: [{ ...MONITOR, tool: 'run_query' }], release: { kind: 'github-deployment' } });
    deployed();
    await engine.release(rig.d, { watchId: id });
    expect(rig.asked.some((a) => a.includes('deployments'))).toBe(false);
    expect([state(id), row(id).context.merged, row(id).context.releasedAt]).toEqual(['needs_you', true, 0]);
    await engine.act(rig.d, { id, action: 'confirm', by: 'the owner', approval: signed(id, 'confirm') });
    await engine.validate(rig.d, { watchId: id });
    await engine.release(rig.d, { watchId: id });
    expect(state(id)).toBe('watching');
  });

  test('a watch started on the hub or in T3 posts to no chat app', async () => {
    const id = await mapped(
      { monitors: [{ ...MONITOR, tool: 'run_query' }], release: { kind: 'github-deployment' } },
      null,
    );
    expect([state(id), notices()]).toEqual(['needs_you', []]);
  });

  test('merged and deployed: ticks wait for the usual, hour by hour; a spike fires once, wakes triage, and the fix waits for the owner', async () => {
    const id = await armed();
    deployed();
    await engine.release(rig.d, { watchId: id });
    const w = row(id);
    expect([w.state, w.context.endsAt]).toEqual(['watching', rig.ctx.clock + 4 * 3600]);
    expect(notices().at(-1)?.[0]).toBe('released');
    expect(job('watch-end')?.delayMs).toBe(4 * 3600 * 1000);
    expect(rig.jobs.every.has(`tick-${id}`)).toBe(false); // no ticks before the baseline
    expect(job('watch-baseline')?.id).toBe(`baseline-${id}-${rig.ctx.clock}`);
    const before = rig.calls().length;
    await engine.baseline(rig.d, { watchId: id });
    const reads = rig.calls().slice(before);
    expect(reads.map((c) => c.arguments['start'])).toEqual([
      ...[0, 1, 2, 3].map((k) => iso(rig.ctx.clock - 86400 + k * 3600)),
      ...[0, 1, 2, 3].map((k) => iso(rig.ctx.clock - 7 * 86400 + k * 3600)),
    ]);
    expect(store.monitorsOf(rig.d, id)[0]?.baseline).toEqual({ usual: { payment_failed: [2, 2, 2, 2] }, windows: 2 });
    expect(rig.jobs.every.get(`tick-${id}`)).toBe(5 * 60_000);

    rig.ctx.clock += 900;
    await engine.tick(rig.d, { watchId: id });
    expect([state(id), store.monitorsOf(rig.d, id)[0]?.state]).toEqual(['watching', 'quiet']);

    rig.answers({ query_logs: { text: csv({ payment_failed: 41 }) } });
    rig.ctx.clock += 900;
    await engine.tick(rig.d, { watchId: id });
    expect([state(id), store.monitorsOf(rig.d, id)[0]?.state]).toEqual(['hit', 'firing']);
    const hit = store.hitsOf(rig.d, id)[0] as store.HitRow;
    expect([hit.title, hit.value, hit.severe, hit.isNew]).toEqual(['payment_failed', 41, true, false]);
    expect(notices().at(-1)?.[1]).toBe(
      '#123 in production: payment_failed events: 41 in 15 min, usually under 1. Looking into it.',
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

    const opened = rig.ctx.clock;
    rig.handOver((file) => [
      file,
      { pr: { repo: 'acme/api', number: 131, url: 'https://github.com/acme/api/pull/131' } },
    ]);
    rig.gh['api user'] = 'sara-gh';
    rig.gh['pr view 131'] = prJson({
      url: 'https://github.com/acme/api/pull/131',
      author: { login: 'sara-gh' },
      isDraft: true,
      createdAt: iso(opened),
      headRefOid: 'h131',
    });
    rig.gh['pr ready 131'] = '';
    await engine.fix(rig.d, { watchId: id, hitId: hit.id }, noop);
    expect(rig.sent.at(-1)).toContain('DRAFT pull request in acme/api');
    expect(store.hitRow(rig.d, hit.id)?.fixState).toBe('waiting_owner');
    expect(notices().at(-1)).toEqual([
      'fix',
      'Fix for #123 is ready: https://github.com/acme/api/pull/131 (not reviewed). It fixes: payment_failed events. Merge it?',
      ['merge', 'decline'],
    ]);

    // Merge waits 6 s for an Undo; then it merges only the commit that was reviewed
    const merge = () => ({
      id,
      action: 'merge' as const,
      hit: hit.id,
      by: 'the owner',
      approval: signed(id, 'merge', hit.id),
    });
    expect(await engine.act(rig.d, merge())).toBe('Merging #131 in 6 s.');
    expect(job('watch-merge')?.delayMs).toBe(6000);
    expect(
      await engine.act(rig.d, {
        id,
        action: 'undo',
        hit: hit.id,
        by: 'the owner',
        approval: signed(id, 'undo', hit.id),
      }),
    ).toBe('Undone: nothing was merged.');
    expect([store.hitRow(rig.d, hit.id)?.fixState, rig.jobs.cancelled.at(-1)]).toEqual([
      'waiting_owner',
      job('watch-merge')?.id,
    ]);
    await engine.merge(rig.d, { watchId: id, hitId: hit.id }); // the job that was taken back, run anyway: nothing
    expect(rig.asked.some((a) => a.startsWith('pr merge'))).toBe(false);
    await engine.act(rig.d, merge());
    expect(await refused(engine.act(rig.d, merge()))).toContain('not waiting for you');
    rig.gh['pr merge 131'] = '';
    await engine.merge(rig.d, { watchId: id, hitId: hit.id });
    expect(rig.asked.find((a) => a.startsWith('pr merge'))).toBe(
      'pr merge 131 -R acme/api --squash --match-head-commit h131',
    );
    expect([state(id), store.hitRow(rig.d, hit.id)?.fixState]).toEqual(['watching', 'merged']);

    rig.ctx.clock = row(id).context.endsAt;
    await engine.end(rig.d, { watchId: id });
    expect(state(id)).toBe('done');
    expect(notices().at(-1)?.[1]).toBe(
      '#123: Didn’t work. payment_failed events (fixed by https://github.com/acme/api/pull/131).',
    );
    expect((await viewOf(rig.d, row(id))).verdict).toBe('failed');
    expect(rig.jobs.every.has(`tick-${id}`)).toBe(false);
    expect(store.monitorsOf(rig.d, id)[0]?.context.disabled).toBe('watch_over');
  });

  test('the fix PR must be the one asked for: in the watched repository, the owner’s, new, and a draft', async () => {
    const id = await released();
    rig.answers({ query_logs: { text: csv({ payment_failed: 41 }) } });
    rig.ctx.clock += 900;
    await engine.tick(rig.d, { watchId: id });
    const hit = store.hitsOf(rig.d, id)[0] as store.HitRow;
    rig.handOver((file) => [file, { verdict: 'ours', summary: 'Ours.' }]);
    await engine.wake(rig.d, { watchId: id, hitId: hit.id }, noop);
    rig.gh['api user'] = 'sara-gh';
    const pr = { repo: 'acme/api', number: 131 };
    rig.gh['pr view 131'] = prJson({ author: { login: 'someone-else' }, isDraft: true, createdAt: iso(rig.ctx.clock) });
    expect(await engine.fixRefused(rig.d, row(id), { repo: 'other/repo', number: 131 }, rig.ctx.clock)).toEqual({
      why: 'the fix is in other/repo, not acme/api',
    });
    expect(await engine.fixRefused(rig.d, row(id), pr, rig.ctx.clock)).toEqual({ why: '#131 is not the owner’s PR' });
    rig.gh['pr view 131'] = prJson({ author: { login: 'sara-gh' }, isDraft: false, createdAt: iso(rig.ctx.clock) });
    expect(await engine.fixRefused(rig.d, row(id), pr, rig.ctx.clock)).toEqual({ why: '#131 is not a draft' });
    rig.gh['pr view 131'] = prJson({
      author: { login: 'sara-gh' },
      isDraft: true,
      createdAt: iso(rig.ctx.clock - 86400),
    });
    expect(await engine.fixRefused(rig.d, row(id), pr, rig.ctx.clock)).toEqual({
      why: '#131 was opened before the fix started',
    });
    rig.handOver((file) => [
      file,
      { pr: { ...pr, repo: 'other/repo', url: 'https://github.com/other/repo/pull/131' } },
    ]);
    await engine.fix(rig.d, { watchId: id, hitId: hit.id }, noop);
    expect([state(id), store.hitRow(rig.d, hit.id)?.fixState, rig.asked.some((a) => a.startsWith('pr ready'))]).toEqual(
      ['watching', 'failed', false],
    );
  });

  test('chat notices never carry a log’s raw values or a link off the tool’s site', async () => {
    const id = await released();
    const raw = 'card declined for sam@example.com';
    rig.answers({ query_logs: { text: csv({ [raw]: 40 }) } });
    rig.ctx.clock += 900;
    await engine.tick(rig.d, { watchId: id });
    const hit = store.hitsOf(rig.d, id)[0] as store.HitRow;
    expect([hit.title, hit.isNew]).toEqual([raw, true]); // the hub's, never the chat's
    expect(notices().at(-1)?.[1]).toBe(
      '#123 in production: payment_failed events: 40 in 15 min, none before the release. Looking into it.',
    );
    expect(engine.safeLink(rig.ctx, 'logs', 'https://logs.example.com/issues/1')).toBe(
      'https://logs.example.com/issues/1',
    );
    expect(engine.safeLink(rig.ctx, 'logs', 'https://github.com/acme/api/pull/1')).toBe(
      'https://github.com/acme/api/pull/1',
    );
    expect(engine.safeLink(rig.ctx, 'logs', 'http://logs.example.com/x')).toBe('');
    expect(engine.safeLink(rig.ctx, 'logs', 'https://127.0.0.1:7190/api')).toBe('');
    expect(engine.safeLink(rig.ctx, 'logs', 'https://evil.test/x')).toBe('');
    // the registrable domain on the public suffix list, never a look-alike two labels from the end
    expect(engine.safeLink(rig.ctx, 'logs', 'https://example.github.io/x')).toBe('');
    expect(engine.safeLink(rig.ctx, 'logs', 'https://example.evil.test/x')).toBe('');
    expect(engine.safeLink(rig.ctx, 'logs', 'https://github.com.evil.test/x')).toBe('');
    writeFileSync(rig.ctx.paths.mcpStore, JSON.stringify({ uk: { url: 'https://mcp.logs.example.co.uk/mcp' } }));
    expect(engine.safeLink(rig.ctx, 'uk', 'https://app.example.co.uk/e/1')).toBe('https://app.example.co.uk/e/1');
    expect(engine.safeLink(rig.ctx, 'uk', 'https://anyone.co.uk/e/1')).toBe('');
  });

  test('a model-written title reaches chat as plain words: no mention, link or markup, and short', async () => {
    const title = `<!channel> *urgent* <https://evil.test|see> @sam \`pay\` errors ${'x'.repeat(50)}`;
    const id = await released({ monitors: [{ ...MONITOR, title }], release: { kind: 'github-deployment' } });
    rig.answers({ query_logs: { text: csv({ payment_failed: 41 }) } });
    rig.ctx.clock += 900;
    await engine.tick(rig.d, { watchId: id });
    const text = notices().at(-1)?.[1] ?? '';
    expect(text).toStartWith('#123 in production: channel urgent evil·test see sam pay errors xxx');
    expect(text).not.toMatch(/[<>*`@|!]/);
    expect(text.split(': ')[1]?.length).toBeLessThanOrEqual(80);
  });

  test('a model’s words in chat carry no link shape and no italics', () => {
    expect(prompts.chatText('see https://evil.example/reset?u=1')).toBe('see evil·example/reset u=1');
    expect(prompts.chatText('www.evil.example or evil.example/x')).toBe('www·evil·example or evil·example/x');
    expect(prompts.chatText('_urgent_ fix: payment_failed rose 3.5x, see _this_')).toBe(
      'urgent fix: payment_failed rose 3.5x, see this',
    );
  });

  test('chat never carries an error’s text: the watch’s card on the hub does', async () => {
    const { id } = await engine.start(rig.d, { pr: 'acme/api#123', by: 'the owner in Slack', called: FROM_SLACK });
    rig.d.chats.start = () => Promise.resolve({ error: 'token for sam@example.com was refused' });
    await engine.explore(rig.d, { watchId: id }, noop);
    expect([row(id).context.need?.detail, notices().at(-1)?.[1]]).toEqual([
      'Could not start the exploration chat: token for sam@example.com was refused',
      "#123's watch stopped on an error. Retry it from the hub. Details on the hub: https://hub.example.com/agents/sara#watches",
    ]);
  });

  test('before the usual is in only absolute rules fire; out of tries reading it, ticks start without it', async () => {
    const id = await armed();
    deployed();
    await engine.release(rig.d, { watchId: id });
    rig.answers({}); // every read fails
    expect(await refused(engine.baseline(rig.d, { watchId: id }))).toContain('the usual could not be read');
    expect(rig.jobs.every.has(`tick-${id}`)).toBe(false);
    await engine.jobFailed(rig.d, 'watch-baseline', { watchId: id }, 'no answer');
    expect([store.monitorsOf(rig.d, id)[0]?.baseline?.windows, rig.jobs.every.has(`tick-${id}`)]).toEqual([0, true]);
    rig.answers({ query_logs: { text: csv({ payment_failed: 40 }) } });
    rig.ctx.clock += 300;
    await engine.tick(rig.d, { watchId: id });
    expect([state(id), store.hitsOf(rig.d, id)]).toEqual(['watching', []]); // a ratio rule: nothing to compare with
  });

  test('a triage or fix out of tries frees the watch; a fix waiting after the window stops the ticks', async () => {
    const id = await released();
    rig.answers({ query_logs: { text: csv({ payment_failed: 41 }) } });
    rig.ctx.clock += 900;
    await engine.tick(rig.d, { watchId: id });
    const hit = store.hitsOf(rig.d, id)[0] as store.HitRow;
    await engine.jobFailed(rig.d, 'watch-wake', { watchId: id, hitId: hit.id }, 'T3 refused');
    expect([state(id), store.hitRow(rig.d, hit.id)?.fixState]).toEqual(['watching', 'failed']);
    // a held fix: the window ends, ticks stop, only GitHub is followed
    const fixing = store.move(rig.d, id, { type: 'hit' });
    store.move(rig.d, id, { type: 'triaged', verdict: 'ours' });
    expect(fixing).toBe('hit');
    rig.ctx.clock = row(id).context.endsAt + 1;
    await engine.end(rig.d, { watchId: id });
    expect([
      state(id),
      row(id).context.windowOver,
      rig.jobs.every.has(`tick-${id}`),
      rig.jobs.every.get(`release-${id}`),
    ]).toEqual(['fixing', true, false, 10 * 60_000]);
  });

  test('a watch held on the owner when its window ends is done, not held for ever', async () => {
    const id = await released();
    store.move(rig.d, id, { type: 'failed', detail: 'a bug' });
    rig.ctx.clock = row(id).context.endsAt + 60;
    await engine.release(rig.d, { watchId: id }); // any step after the end reaches it
    expect(state(id)).toBe('done');
  });

  test('a sign-in lost while a hit waits for triage: triage runs again once signed in, and the fix goes on', async () => {
    const id = await released();
    rig.answers({ query_logs: { text: csv({ payment_failed: 41 }) } });
    rig.ctx.clock += 900;
    await engine.tick(rig.d, { watchId: id });
    const hit = (store.hitsOf(rig.d, id)[0] as store.HitRow).id;
    expect(state(id)).toBe('hit');
    await signinLost(id);
    expect([state(id), row(id).context.resumeTo]).toEqual(['needs_you', 'hit']);
    const sent = rig.sent.length;
    await engine.wake(rig.d, { watchId: id, hitId: hit }, noop); // its job runs while held: nothing sent, it ends
    expect(rig.sent.length).toBe(sent);
    await signedIn();
    expect(state(id)).toBe('hit');
    const again = rig.jobs.added.findLast((j) => j.name === 'watch-wake');
    expect([again?.id.startsWith('wake-'), again?.fresh]).toEqual([true, true]);
    rig.handOver((file) => [file, { verdict: 'ours', summary: 'Ours.' }]);
    await engine.wake(rig.d, { watchId: id, hitId: hit }, noop);
    expect([state(id), store.hitRow(rig.d, hit)?.fixState, job('watch-fix')?.data['hitId']]).toEqual([
      'fixing',
      'drafting',
      hit,
    ]);
  });

  test('a sign-in lost while a fix waits: Not now meanwhile is kept, and the watch goes on watching to the end', async () => {
    const { id, hit } = await fixWaiting();
    await signinLost(id);
    expect([state(id), row(id).context.resumeTo, engine.asksOf(rig.d)]).toEqual(['needs_you', 'fixing', 2]);
    await engine.act(rig.d, { id, action: 'decline', hit, by: 'the owner' });
    await signedIn();
    expect([state(id), store.hitRow(rig.d, hit)?.fixState, engine.asksOf(rig.d)]).toEqual(['watching', 'declined', 0]);
    rig.ctx.clock = row(id).context.endsAt + 1;
    await engine.end(rig.d, { watchId: id });
    expect(state(id)).toBe('done');
  });

  test('a sign-in lost while the fix is drafted: the fix job runs again once signed in', async () => {
    const { id, hit } = await triagedOurs();
    await signinLost(id);
    await engine.fix(rig.d, { watchId: id, hitId: hit }, noop); // held: it ends without sending
    await signedIn();
    expect([state(id), rig.jobs.added.findLast((j) => j.name === 'watch-fix')?.fresh]).toEqual(['fixing', true]);
    await fixOpened(id, hit);
    expect(store.hitRow(rig.d, hit)?.fixState).toBe('waiting_owner');
  });

  test('Stop ends the steps waiting on the chat and the fixes: nothing left asking, no Merge after it', async () => {
    const { id, hit } = await triagedOurs();
    let sends = 0; // once the fix is sent, the chat goes on and never hands over
    const chats = rig.d.chats;
    const send = (thread: string, message: string) => chats.send(thread, message);
    rig.d.chats = {
      ...chats,
      send: (thread, message) => {
        sends += 1;
        return sends === 1 ? send(thread, message) : Promise.resolve(true);
      },
    };
    rig.d.chats.running = () => Promise.resolve(sends > 0);
    const step = engine.fix(rig.d, { watchId: id, hitId: hit }, noop).then(() => 'ended');
    await Bun.sleep(30);
    await engine.act(rig.d, { id, action: 'stop', by: 'the owner' });
    expect(await within(step, 500)).toBe('ended');
    expect([sends, store.hitRow(rig.d, hit)?.fixState, engine.asksOf(rig.d)]).toEqual([1, 'dismissed', 0]);
  });

  test('Stop with a fix waiting for Merge: the fix is dismissed and its Merge card taken back', async () => {
    const { id, hit } = await fixWaiting();
    expect([engine.asksOf(rig.d), notices().some((n) => n[2].includes('merge'))]).toEqual([1, true]);
    await engine.act(rig.d, { id, action: 'stop', by: 'the owner' });
    expect([store.hitRow(rig.d, hit)?.fixState, engine.asksOf(rig.d), notices()]).toEqual([
      'dismissed',
      0,
      [['summary', 'Stopped watching #123.', []]],
    ]);
    const approval = signed(id, 'merge', hit);
    expect(await refused(engine.act(rig.d, { id, action: 'merge', hit, by: 'the owner', approval }))).toBe(
      'That fix is not waiting for you any more.',
    );
  });

  test('a step never talks over the chat while it runs: it waits a minute and tries again', async () => {
    const { id, hit } = await triagedOurs();
    rig.d.chats.running = () => Promise.resolve(true);
    const sent = rig.sent.length;
    const got = await engine.fix(rig.d, { watchId: id, hitId: hit }, noop).catch((e: unknown) => e);
    expect([got instanceof engine.Later && got.untilMs, rig.sent.length]).toEqual([
      (rig.ctx.clock + engine.BUSY_WAIT_S) * 1000,
      sent,
    ]);
  });

  test('looks into claims run on their own lane, one at a time; a failed merge frees its id for Try again', () => {
    expect([jobs.investigate.queue, jobs.WATCH, jobs.merge.options.removeOnFail]).toEqual([
      'watch-look',
      'watch',
      true,
    ]);
  });

  test('a hit seen as the watch is held on the owner is reported, not thrown', async () => {
    const id = await released();
    rig.answers({ query_logs: { text: csv({ payment_failed: 41 }) } });
    store.move(rig.d, id, { type: 'signin_lost', server: 'other', detail: 'x' });
    store.move(rig.d, id, { type: 'signed_in' });
    const hitting = engine.tick(rig.d, { watchId: id });
    store.move(rig.d, id, { type: 'failed', detail: 'mid-tick' }); // moved while the tick runs
    rig.ctx.clock += 900;
    expect(await refused(hitting)).toBe('');
  });

  test('two ticks at once add a hit once and neither throws', async () => {
    const id = await released();
    rig.answers({ query_logs: { text: csv({ payment_failed: 41 }) } });
    rig.ctx.clock += 900;
    const both = await Promise.all(
      [engine.tick(rig.d, { watchId: id }), engine.tick(rig.d, { watchId: id })].map(refused),
    );
    expect([
      both,
      store.hitsOf(rig.d, id).length,
      rig.jobs.added.filter((j) => j.name === 'watch-wake').length,
    ]).toEqual([['', ''], 1, 1]);
  });

  test('a feature claim: confirmed by its uses, failing on an error on its path, which wakes triage', async () => {
    const claim = { id: 'gift', kind: 'feature', text: 'adds the gift-card balance check', samples: 5 };
    const uses = {
      ...MONITOR,
      id: 'gift-uses',
      title: 'Gift-card balance checks',
      claim: 'gift',
      role: 'uses',
      rule: undefined,
      read: { format: 'csv', value: ['n'], op: 'sum' },
    };
    const errors = {
      ...MONITOR,
      id: 'gift-errors',
      title: 'Gift-card errors',
      claim: 'gift',
      role: 'errors',
      rule: undefined,
      tool: 'run_query',
    };
    rig.answers({ query_logs: { text: csv({ ok: 6 }) }, run_query: { text: csv({}) } });
    const id = await released({ claims: [claim], monitors: [uses, errors], release: { kind: 'github-deployment' } });
    expect(store.claimsOf(rig.d, id)[0]?.state).toBe('watching');
    rig.ctx.clock += 900;
    await engine.tick(rig.d, { watchId: id });
    expect(store.claimsOf(rig.d, id)[0]?.state).toBe('confirmed');
    expect(notices().at(-1)?.[1]).toBe('#123 "adds the gift-card balance check": confirmed.');
    rig.answers({
      query_logs: { text: csv({ ok: 3 }) },
      run_query: { text: csv({ 'DrizzleQueryError on gift_cards.balance': 12 }) },
    });
    rig.ctx.clock += 900;
    await engine.tick(rig.d, { watchId: id });
    const c = store.claimsOf(rig.d, id)[0];
    expect([c?.state, c?.context.detail, state(id)]).toEqual([
      'failing',
      'DrizzleQueryError on gift_cards.balance (12×)',
      'hit',
    ]);
    expect(job('watch-wake')?.data['hitId']).toBe(`${id}/claim/gift`);
    expect(notices().at(-1)?.[1]).toBe('#123: "adds the gift-card balance check" isn’t working.');
    rig.handOver((file) => [file, { verdict: 'not_ours', summary: 'A migration ran late for sam@example.com.' }]);
    await engine.wake(rig.d, { watchId: id, hitId: `${id}/claim/gift` }, noop);
    expect(rig.sent.at(-1)).toContain(
      'The PR claims it adds the gift-card balance check, and in production that is failing',
    );
    // the model's words stay on the hub; chat gets the claim's state and a link
    expect(notices().at(-1)?.[1]).toBe(
      '#123: "adds the gift-card balance check" isn’t working, but not because of this PR. Details on the hub: https://hub.example.com/agents/sara#watches',
    );
    rig.ctx.clock = row(id).context.endsAt;
    await engine.end(rig.d, { watchId: id });
    expect(row(id).summary).toContain('DrizzleQueryError on gift_cards.balance (12×)'); // the hub's
    expect(notices().at(-1)?.[1]).toBe(
      '#123: Didn’t work. "adds the gift-card balance check": failing; no new issues in 4 h after release. Details on the hub: https://hub.example.com/agents/sara#watches',
    );
  });

  test('a performance claim with no real change is not confirmed at the end: it is looked into and the verdict is partly', async () => {
    const claim = { id: 'board', kind: 'performance', text: 'speeds up the board query', unit: 'ms', samples: 10 };
    const p95 = {
      ...MONITOR,
      id: 'board-p95',
      title: 'Board query p95',
      claim: 'board',
      role: 'measure',
      rule: undefined,
      read: { format: 'csv', value: ['n'], op: 'value' },
    };
    rig.answers({ query_logs: { text: csv({ p95: 420 }) } });
    const id = await released({ claims: [claim], monitors: [p95], release: { kind: 'github-deployment' } });
    expect(store.claimsOf(rig.d, id)[0]?.context.before).toBe(420);
    rig.answers({ query_logs: { text: csv({ p95: 415 }) } });
    for (let i = 0; i < 16; i++) {
      rig.ctx.clock += 900;
      await engine.tick(rig.d, { watchId: id });
    }
    rig.ctx.clock = row(id).context.endsAt;
    await engine.end(rig.d, { watchId: id });
    const c = store.claimsOf(rig.d, id)[0];
    expect([state(id), c?.state, c?.context.detail]).toEqual([
      'done',
      'not_confirmed',
      'no real change: 420 ms → 415 ms',
    ]);
    const view = await viewOf(rig.d, row(id));
    expect([view.verdict, view.claims[0]?.measure]).toEqual([
      'partly',
      { before: 420, after: 415, unit: 'ms', samples: 0 },
    ]);
    expect([row(id).summary, notices().at(-1)?.[1]]).toEqual([
      '#123: Partly verified. speeds up the board query: not confirmed (no real change: 420 ms → 415 ms); no new issues in 4 h after release.',
      '#123: Partly verified. "speeds up the board query": not confirmed; no new issues in 4 h after release. Details on the hub: https://hub.example.com/agents/sara#watches',
    ]);
    expect(job('watch-investigate')?.data).toEqual({ watchId: id, claimId: `${id}/board` });
    rig.handOver((file) => [
      file,
      { summary: 'The new index is not used: the planner picks a seq scan.', follow_up: 'Add the composite index.' },
    ]);
    await engine.investigate(rig.d, { watchId: id, claimId: `${id}/board` }, noop);
    expect(store.claimsOf(rig.d, id)[0]?.context.report).toBe(
      'The new index is not used: the planner picks a seq scan.\nFollow-up: Add the composite index.',
    );
    expect(notices().at(-1)?.[1]).toBe(
      '#123 "speeds up the board query": looked into it. Details on the hub: https://hub.example.com/agents/sara#watches',
    );
  });

  test('a claim nothing connected can show is said plainly, and does not hold the watch', async () => {
    const id = await released({
      claims: [
        {
          id: 'email',
          kind: 'feature',
          text: 'rewords the receipt email',
          cannot_observe: 'can’t be checked from production logs',
        },
      ],
      monitors: [MONITOR],
      release: { kind: 'github-deployment' },
    });
    const c = store.claimsOf(rig.d, id)[0];
    expect([c?.state, c?.context.detail, state(id)]).toEqual([
      'not_observable',
      'can’t be checked from production logs',
      'watching',
    ]);
  });

  test('a monitor that fails is sent back once to the same chat; still failing, the watch says nothing can see production', async () => {
    const broken = { ...MONITOR, tool: 'search' };
    const id = await mapped({ monitors: [broken] });
    expect(rig.sent.at(-1)).toContain('pay-errors: logs has no tool search');
    expect([state(id), job('watch-explore')?.data['sent']]).toEqual(['mapping', true]);
    await engine.explore(rig.d, { watchId: id, sent: true }, noop);
    await engine.validate(rig.d, { watchId: id });
    expect([state(id), row(id).context.need?.kind]).toEqual(['needs_you', 'no_signal']);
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

  test('a ratio monitor whose window is only "the last N minutes" is sent back: code reads the hours before', async () => {
    const relative = { ...MONITOR, args: { query: 'x', start: '-{{minutes}}m' } };
    await mapped({ monitors: [relative] });
    expect(rig.sent.at(-1)).toContain(
      'pay-errors: it is compared with the usual, so its window must be {{start}}/{{end}}',
    );
  });

  test('nothing connected sees production: the owner is asked once, never a blank failure', async () => {
    const { id } = await engine.start(rig.d, { pr: 'acme/api#123', by: 'the owner' });
    rig.handOver((file) => [file, { monitors: [], cannot_see: 'no log or error tool is connected' }]);
    await engine.explore(rig.d, { watchId: id }, noop);
    expect([state(id), row(id).context.need]).toEqual([
      'needs_you',
      { kind: 'no_signal', server: '', detail: 'no log or error tool is connected' },
    ]);
  });

  test('a connector whose sign-in mcp-remote cannot renew pauses the watch; a token connector that answers again frees it', async () => {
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
    const w = row(id);
    expect([w.state, w.context.need?.kind, w.context.need?.server]).toEqual(['needs_you', 'signin', 'logs']);
    expect(store.signinOf(rig.d, 'logs').value).toBe('needs_signin');
    expect(notices().at(-1)?.[1]).toBe("#123 is paused: sign in to logs again on the hub's Accounts page.");
    const view = await viewOf(rig.d, w);
    expect([view.monitors[0]?.points.at(-1)?.verdict, view.signins.map((s) => [s.server, s.state])]).toEqual([
      'missed',
      [['logs', 'needs_signin']],
    ]);
    // the owner fixed the token: it has no expiry to read, so an answer is the sign-in check
    await rig.d.mcp.close();
    rig.answers({ query_logs: { text: csv({ payment_failed: 2 }) } });
    expect(await engine.checkSignin(rig.d, 'logs')).toBe('ok');
    expect(state(id)).toBe('watching');
  });

  test('an OAuth sign-in near expiry is renewed through mcp-remote; a renewal that never came back lapses', async () => {
    const id = await released();
    const url = 'https://mcp.logs.example.com/mcp';
    writeFileSync(rig.ctx.paths.mcpStore, JSON.stringify({ logs: { url, shared: true } }));
    const auth = join(rig.ctx.paths.mcpAuth, 'mcp-remote-v1');
    mkdirSync(auth, { recursive: true });
    const tokens = join(auth, `${createHash('md5').update(url).digest('hex')}_tokens.json`);
    writeFileSync(tokens, JSON.stringify({ access_token: 'a', expires_at: (rig.ctx.clock + 60) * 1000 }));
    store.moveSigninRow(rig.d, 'logs', { type: 'disconnected' });
    expect(await engine.checkSignin(rig.d, 'logs')).toBe('ok'); // connected: it was due and the probe answered
    expect(state(id)).toBe('watching');
    store.moveSigninRow(rig.d, 'logs', { type: 'due' }); // a crash mid-renewal
    rig.ctx.clock += engine.REFRESH_STUCK_S + 1;
    writeFileSync(tokens, JSON.stringify({ access_token: 'a', expires_at: (rig.ctx.clock + 3600) * 1000 }));
    expect(await engine.checkSignin(rig.d, 'logs')).toBe('expired');
  });

  test('a monitor must read what its claim needs: a performance claim one value, a fix claim a count', async () => {
    const claims = [
      { id: 'fast', kind: 'performance', text: 'speeds up the board query', unit: 'ms' },
      { id: 'gone', kind: 'fix', text: 'fixes the timeout' },
    ];
    const counted = { ...MONITOR, id: 'fast-p95', claim: 'fast', role: 'measure', rule: undefined };
    const valued = {
      ...MONITOR,
      id: 'gone-errors',
      claim: 'gone',
      role: 'measure',
      rule: undefined,
      read: { ...MONITOR.read, op: 'value' },
    };
    await mapped({ claims, monitors: [counted, valued], release: { kind: 'github-deployment' } });
    expect(rig.sent.at(-1)).toContain(
      'fast-p95: a performance claim reads one value: "role": "measure", "op": "value"',
    );
    expect(rig.sent.at(-1)).toContain('gone-errors: a fix claim counts its error: "role": "measure", "op": "count"');
  });

  test('a review the companion did is the commit the merge takes; looking for it never holds a job', async () => {
    const { id, hit } = await triagedOurs();
    rig.d.hasBot = () => true;
    await fixOpened(id, hit);
    // the fix job ends at once: the review is looked for by its own short jobs, a minute apart
    expect([store.hitRow(rig.d, hit)?.fixState, job('watch-review')?.delayMs]).toEqual(['pr_open', 60_000]);
    const handover = rig.d.db.select().from(handovers).get();
    expect([handover?.repo, handover?.number, handover?.state]).toEqual(['acme/api', 131, 'open']);
    const looks = rig.jobs.added.filter((j) => j.name === 'watch-review').length;
    rig.ctx.clock += 60;
    await engine.review(rig.d, { watchId: id, hitId: hit });
    expect(rig.jobs.added.filter((j) => j.name === 'watch-review').length).toBe(looks + 1); // not yet: looks again
    // the companion reviewed the head after a push (h132), not the one handed over (h131)
    const url = 'https://github.com/acme/api/pull/131#pullrequestreview-77';
    rig.d.db.update(handovers).set({ state: 'done', verdict: 'approve', url }).run();
    rig.gh['pulls/131/reviews/77'] = 'h132\n';
    await engine.review(rig.d, { watchId: id, hitId: hit });
    expect([store.hitRow(rig.d, hit)?.fixState, store.hitRow(rig.d, hit)?.fixContext?.sha]).toEqual([
      'waiting_owner',
      'h132',
    ]);
    expect(notices().at(-1)?.[1]).toContain('(review: approved)');
    await engine.act(rig.d, { id, action: 'merge', hit, by: 'the owner', approval: signed(id, 'merge', hit) });
    rig.gh['pr merge 131'] = '';
    await engine.merge(rig.d, { watchId: id, hitId: hit });
    expect(rig.asked.find((a) => a.startsWith('pr merge'))).toBe(
      'pr merge 131 -R acme/api --squash --match-head-commit h132',
    );
  });

  test('a companion that never picks the review up: offered unreviewed after a few minutes', async () => {
    const { id, hit } = await triagedOurs();
    rig.d.hasBot = () => true;
    await fixOpened(id, hit);
    rig.ctx.clock += 301;
    await engine.review(rig.d, { watchId: id, hitId: hit });
    const fix = store.hitRow(rig.d, hit)?.fixContext;
    expect([store.hitRow(rig.d, hit)?.fixState, fix?.review, fix?.why]).toEqual([
      'waiting_owner',
      'none',
      'the companion did not pick it up',
    ]);
  });

  test('an Undo once GitHub is merging is refused: it never says nothing was merged while it merges', async () => {
    const { id, hit } = await fixWaiting();
    await engine.act(rig.d, { id, action: 'merge', hit, by: 'the owner', approval: signed(id, 'merge', hit) });
    let answer: (v: { code: number; out: string }) => void = () => undefined;
    const gh = rig.d.gh;
    rig.d.gh = (args) =>
      args[0] === 'pr' && args[1] === 'merge'
        ? new Promise((resolve) => {
            answer = resolve;
          })
        : gh(args);
    const merging = engine.merge(rig.d, { watchId: id, hitId: hit });
    await Bun.sleep(1);
    expect(store.hitRow(rig.d, hit)?.fixState).toBe('merge_running');
    const undo = { id, action: 'undo' as const, hit, by: 'the owner', approval: signed(id, 'undo', hit) };
    expect(await refused(engine.act(rig.d, undo))).toBe('Too late: it is merging.');
    answer({ code: 0, out: '' });
    await merging;
    expect(store.hitRow(rig.d, hit)?.fixState).toBe('merged');
  });

  test('a fix that changed since its review is not offered again: the owner merges it on GitHub if they want', async () => {
    const { id, hit } = await fixWaiting();
    await engine.act(rig.d, { id, action: 'merge', hit, by: 'the owner', approval: signed(id, 'merge', hit) });
    rig.d.gh = () => Promise.resolve({ code: 1, out: 'Head branch was modified. Review and try the merge again.' });
    await engine.merge(rig.d, { watchId: id, hitId: hit });
    expect([store.hitRow(rig.d, hit)?.fixState, notices().at(-1)]).toEqual([
      'waiting_owner',
      [
        'fix',
        "Didn't merge the fix for #123: it changed since it was reviewed. Merge it on GitHub if you still want it.",
        ['decline'],
      ],
    ]);
  });

  test('a fix PR GitHub shows no head commit for is refused: a merge is always pinned', async () => {
    const { id } = await triagedOurs();
    rig.gh['api user'] = 'sara-gh';
    rig.gh['pr view 131'] = prJson({
      author: { login: 'sara-gh' },
      isDraft: true,
      createdAt: iso(rig.ctx.clock),
      headRefOid: '',
    });
    expect(await engine.fixRefused(rig.d, row(id), { repo: 'acme/api', number: 131 }, rig.ctx.clock)).toEqual({
      why: 'GitHub showed no head commit for #131',
    });
  });

  test('Not now leaves the fix unmerged and frees the watch', async () => {
    const { id, hit } = await fixWaiting();
    expect(await engine.act(rig.d, { id, action: 'decline', hit, by: 'the owner' })).toBe('Left it unmerged.');
    expect([state(id), store.hitRow(rig.d, hit)?.fixState, row(id).log.at(-1)?.what]).toEqual([
      'watching',
      'declined',
      'declined https://github.com/acme/api/pull/131',
    ]);
  });

  test('a fix the owner merged on GitHub ends its wait at the next poll', async () => {
    const { id, hit } = await fixWaiting();
    rig.gh['pr view 131'] = prJson({ state: 'MERGED', url: 'https://github.com/acme/api/pull/131' });
    await engine.release(rig.d, { watchId: id });
    expect([state(id), store.hitRow(rig.d, hit)?.fixState]).toEqual(['watching', 'merged']);
  });

  test('mute and unmute a monitor; triage’s noise mutes it or loosens its rule', async () => {
    const id = await released();
    expect(await engine.act(rig.d, { id, action: 'mute', monitor: 'pay-errors', by: 'the owner' })).toBe(
      'Muted payment_failed events.',
    );
    expect(store.monitorsOf(rig.d, id)[0]?.state).toBe('disabled');
    expect(await engine.act(rig.d, { id, action: 'unmute', monitor: 'pay-errors', by: 'the owner' })).toBe(
      'payment_failed events is back on.',
    );
    expect(await refused(engine.act(rig.d, { id, action: 'unmute', monitor: 'pay-errors', by: 'x' }))).toBe(
      'It cannot come back.',
    );
    expect(await refused(engine.act(rig.d, { id, action: 'mute', monitor: 'nope', by: 'x' }))).toBe('No such monitor.');
    // noise with a looser factor: the rule changes, the monitor keeps running
    rig.answers({ query_logs: { text: csv({ payment_failed: 41 }) } });
    rig.ctx.clock += 900;
    await engine.tick(rig.d, { watchId: id });
    const first = store.hitsOf(rig.d, id)[0] as store.HitRow;
    rig.handOver((file) => [file, { verdict: 'noise', summary: 'Retries after a deploy.', tune: { factor: 20 } }]);
    await engine.wake(rig.d, { watchId: id, hitId: first.id }, noop);
    const m = store.monitorsOf(rig.d, id)[0];
    expect([state(id), m?.spec.rule, m?.state]).toEqual(['watching', { type: 'ratio', factor: 20, min: 5 }, 'firing']);
    // noise that should go quiet: muted by triage
    rig.answers({ query_logs: { text: csv({ other_event: 90 }) } });
    rig.ctx.clock += 900;
    await engine.tick(rig.d, { watchId: id });
    const second = store.hitsOf(rig.d, id).find((h) => h.id !== first.id) as store.HitRow;
    rig.handOver((file) => [file, { verdict: 'noise', summary: 'A batch job.', tune: { mute: true } }]);
    await engine.wake(rig.d, { watchId: id, hitId: second.id }, noop);
    expect(store.monitorsOf(rig.d, id)[0]?.state).toBe('disabled');
  });

  test('retry after an error goes back to the step that failed', async () => {
    const { id } = await engine.start(rig.d, { pr: 'acme/api#123', by: 'the owner' });
    store.move(rig.d, id, { type: 'failed', detail: 'T3 was restarting' });
    expect(await engine.act(rig.d, { id, action: 'retry', by: 'the owner' })).toBe('Going on.');
    expect([state(id), job('watch-explore')?.data]).toEqual(['mapping', { watchId: id }]);
    expect(await refused(engine.act(rig.d, { id, action: 'retry', by: 'the owner' }))).toBe('Nothing to retry.');
  });

  test('a rollback seen by the release poll pauses the ticks; back in production they go on', async () => {
    const id = await released();
    expect(rig.jobs.every.has(`tick-${id}`)).toBe(true);
    rig.gh['deployments?environment=production'] = JSON.stringify([{ id: 10, sha: 'd0' }]);
    rig.gh['deployments/10/statuses'] = JSON.stringify([{ state: 'success', created_at: iso(rig.ctx.clock + 60) }]);
    rig.gh['compare/m1...d0'] = 'behind';
    await engine.release(rig.d, { watchId: id });
    expect([state(id), rig.jobs.every.has(`tick-${id}`), notices().at(-1)?.[0]]).toEqual([
      'paused_rollback',
      false,
      'severe',
    ]);
    rig.gh['compare/m1...d0'] = 'ahead';
    await engine.release(rig.d, { watchId: id });
    expect([state(id), rig.jobs.every.has(`tick-${id}`)]).toEqual(['watching', true]);
  });

  test("stop and extend are the owner's; a stopped watch takes nothing more", async () => {
    const id = await released();
    expect(await engine.act(rig.d, { id, action: 'extend', hours: 2, by: 'the owner' })).toBe(
      'Watching #123 2 h longer.',
    );
    expect(row(id).context.endsAt).toBe(rig.ctx.clock + 6 * 3600);
    expect(await refused(engine.act(rig.d, { id, action: 'extend', hours: 24, by: 'the owner' }))).toContain(
      '24 h after release',
    );
    expect(await engine.act(rig.d, { id, action: 'stop', by: 'the owner' })).toBe('Stopped watching #123.');
    expect(state(id)).toBe('stopped');
    expect(rig.jobs.every.has(`release-${id}`)).toBe(false);
    expect(await refused(engine.act(rig.d, { id, action: 'stop', by: 'the owner' }))).toContain('already over');
  });
});

describe('the owner’s approval is of what they saw, and read again where it is used', () => {
  const CHANGED = 'This changed since you saw it: look at it again before you say yes.';
  const PLAIN = { ...MONITOR, id: 'plain', tool: 'run_query' };
  const GITHUB = { kind: 'github-deployment' };

  test('an Allow shown other calls approves nothing: the plan mapped again asks for its new calls', async () => {
    const id = await mapped({ monitors: [PLAIN], release: GITHUB });
    const old = signed(id, 'confirm'); // the Allow on the card the owner saw
    expect(store.waitingNotices(rig.d).at(-1)?.buttons[0]).toEqual({
      action: 'confirm',
      label: 'Allow',
      hit: '',
      seen: asksSeen('acme/api', [RUN_QUERY]),
    });
    // an answer (not gated) maps it again, and the plan now asks for another call
    const wider = { ...RUN_QUERY, args: { ...PLAIN.args, query: 'events | delete' } };
    rig.handOver((file) => [file, { monitors: [{ ...PLAIN, args: wider.args }], release: GITHUB }]);
    await engine.act(rig.d, { id, action: 'answer', text: 'map it again', by: 'the owner' });
    await engine.explore(rig.d, { watchId: id }, noop);
    await engine.validate(rig.d, { watchId: id });
    expect([state(id), row(id).asks]).toEqual(['needs_you', [wider]]);
    expect(await refused(engine.act(rig.d, { id, action: 'confirm', by: 'the owner', approval: old }))).toBe(CHANGED);
    expect([state(id), store.approvedTools(rig.d), rig.calls()]).toEqual(['needs_you', [], []]);
    // shown again: its Allow carries the new call's hash, and only that one approves it
    expect(store.waitingNotices(rig.d).at(-1)?.buttons[0]?.seen).toBe(asksSeen('acme/api', [wider]));
    await engine.act(rig.d, { id, action: 'confirm', by: 'the owner', approval: signed(id, 'confirm') });
    expect(store.approvedTools(rig.d)).toEqual([{ ...wider, repo: 'acme/api' }]);
  });

  test('an approved call is read again each time: a row written into runs.db approves nothing', async () => {
    await armed({ monitors: [PLAIN], release: GITHUB });
    expect(store.approvedTool(rig.d, 'acme/api', RUN_QUERY)).toBe(true);
    const kept = rig.d.db.select().from(watchTools).get() as typeof watchTools.$inferSelect;
    const forged = { ...RUN_QUERY, args: { query: 'events | delete' } };
    const key = askKey('acme/api', forged);
    const seen = asksSeen('acme/api', [forged]);
    const writes = [
      { approval: '', calls: [forged] }, // no approval
      { approval: sign(CHATS_KEY, { id: 'w', action: 'confirm', seen }), calls: [forged] },
      { approval: kept.approval, calls: kept.calls }, // the owner's real Allow, which never showed this call
      { approval: kept.approval, calls: [forged] }, // and its hash is of other calls
    ];
    rig.d.db
      .insert(watchTools)
      .values({ ...kept, key, args: forged.args })
      .run();
    const got = writes.map((w) => {
      rig.d.db.update(watchTools).set(w).where(eq(watchTools.key, key)).run();
      return store.approvedTool(rig.d, 'acme/api', forged);
    });
    expect(got).toEqual([false, false, false, false]);
    expect(store.approvedTool(rig.d, 'acme/shop', RUN_QUERY)).toBe(false); // the same Allow in another repository
  });

  test('a Merge of another commit is refused and the card shown again; a Merge written into runs.db merges nothing', async () => {
    const { id, hit } = await fixWaiting();
    const older = sign(HUB_KEY, { id, action: 'merge', hit, seen: 'h130' });
    const shown = notices().length;
    expect(await refused(engine.act(rig.d, { id, action: 'merge', hit, by: 'the owner', approval: older }))).toBe(
      CHANGED,
    );
    expect([store.hitRow(rig.d, hit)?.fixState, notices().length]).toEqual(['waiting_owner', shown + 1]);
    expect(store.waitingNotices(rig.d).at(-1)?.buttons[0]).toEqual({
      action: 'merge',
      label: 'Merge',
      hit,
      seen: 'h131',
    });
    await engine.act(rig.d, { id, action: 'merge', hit, by: 'the owner', approval: signed(id, 'merge', hit) });
    // its kept approval swapped for one the chats signed for the same button
    const fix = store.hitRow(rig.d, hit)?.fixContext as FixContext;
    const swapped = sign(CHATS_KEY, { id, action: 'merge', hit, seen: 'h131' });
    rig.d.db
      .update(watchHits)
      .set({ fixContext: { ...fix, approval: swapped } })
      .where(eq(watchHits.id, hit))
      .run();
    rig.gh['pr merge 131'] = '';
    await engine.merge(rig.d, { watchId: id, hitId: hit });
    expect([rig.asked.some((a) => a.startsWith('pr merge')), store.hitRow(rig.d, hit)?.fixState]).toEqual([
      false,
      'waiting_owner',
    ]);
  });

  test('a fix closed on GitHub without merging is declined, and the watch goes on', async () => {
    const { id, hit } = await fixWaiting();
    expect(state(id)).toBe('fixing');
    rig.gh['pr view 131'] = prJson({ url: 'https://github.com/acme/api/pull/131', state: 'CLOSED' });
    await engine.release(rig.d, { watchId: id });
    const fix = store.hitRow(rig.d, hit);
    expect([fix?.fixState, fix?.fixContext?.by, state(id)]).toEqual(['declined', 'the owner on GitHub', 'watching']);
  });

  test('a fix never answered ends its watch a day after the window, and the watch frees its slot', async () => {
    const { id, hit } = await fixWaiting();
    rig.ctx.clock = row(id).context.endsAt + 60;
    await engine.release(rig.d, { watchId: id });
    expect([state(id), store.hitRow(rig.d, hit)?.fixState]).toEqual(['fixing', 'waiting_owner']);
    rig.ctx.clock = row(id).context.endsAt + FIX_WAIT_S;
    await engine.release(rig.d, { watchId: id });
    expect([
      state(id),
      row(id).context.why,
      store.hitRow(rig.d, hit)?.fixState,
      rig.jobs.every.has(`release-${id}`),
    ]).toEqual(['done', 'the fix waited a day after the window', 'dismissed', false]);
  });
});
