// The phone pings (hub/tests/test_hub.py Pings): the loop that reads each agent's T3 database, on agent lab's own T3
// database, which its fake Accounts app reads (it has none of its own otherwise), and on the host agent's Accounts app.
import type { Note, Outcome } from '@agentlab/core/notify';
import { runtime } from '@agentlab/core/runtime';
import type { Payload } from '@agentlab/t3/db';
import { watch } from '@agentlab/t3/db/watch';
import { Database } from 'bun:sqlite';
import { beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Effect, Layer } from 'effect';
import { agentIds, ownerOf } from '@agentlab/platform/cluster';
import { addT3, CHECKS, type T3Rows } from '#tests/backend/support/hub/t3db.ts';
import { readSync } from '#tests/support/t3/read.ts';
import {
  ChatsActivityHost,
  ChatsActivityService,
  type ActivityOf,
  type CancelledOf,
  type T3ActivityApi,
  type WatchOf,
} from '#backend/src/features/chats/index.ts';
import {
  PushWatcherService,
  type Ping,
  type WatcherApi,
  type WatcherOptions,
} from '#backend/src/features/push/index.ts';
import { HOURLY_CAP } from '#backend/src/features/push/utils/watch.ts';
import { editCluster, t3Db, testHub, type TestHub } from '#tests/backend/support/hub/harness.ts';

// thread payloads as T3 writes them: started by the owner, by a tool (a worker), or a subagent of another chat
const PAYLOADS = JSON.parse(
  readFileSync(join(import.meta.dir, '..', '..', 'support', 'hub', 'fixtures', 't3-payloads.json'), 'utf8'),
) as Record<'user' | 'mcp' | 'subagent', Payload>;

// T3's time `seconds` ago
function ago(seconds: number): string {
  return new Date(Date.now() - seconds * 1000).toISOString();
}

// The hub's T3 activity, on the closures that stand for its agents' Accounts apps
const activityOf = (activity: ActivityOf, cancelled: CancelledOf, watch: WatchOf) =>
  Effect.runSync(
    Effect.service(ChatsActivityService).pipe(
      Effect.provide(
        ChatsActivityService.layer.pipe(
          Layer.provide(
            Layer.succeed(ChatsActivityHost, { activityOf: activity, cancelledOf: cancelled, watchOf: watch }),
          ),
        ),
      ),
    ),
  );

let t: TestHub;
let db: string;
beforeEach(() => {
  t = testHub();
  db = t3Db(t, 'lab');
});

const add = (rows: T3Rows): void => {
  addT3(db, rows);
};

// The watcher over the hub's own settings and record of what was sent; its web pushes go to the harness's background
const watcherOf = (
  t3: T3ActivityApi,
  owner: (agent: string) => string,
  deliver: (p: Ping) => Promise<unknown>,
  more: Pick<WatcherOptions, 'notes' | 'page'> = {},
) =>
  Effect.runSync(
    Effect.service(PushWatcherService).pipe(
      Effect.provide(
        PushWatcherService.layer({ t3, owner, deliver, webPush: (d) => t.background.webPush(d), ...more }).pipe(
          Layer.provide(t.hub.pushLayer),
        ),
      ),
    ),
  );

describe('pings', () => {
  let sent: Ping[];
  let watcher: WatcherApi;
  beforeEach(() => {
    sent = [];
    t.hub.push.update('sara@example.com', { device_key: 'sarakey' }); // lab's owner linked her iPhone
    watcher = watcherOf(
      t.hub.t3,
      () => 'sara@example.com',
      (p) => {
        sent.push(p);
        return Promise.resolve();
      },
    );
    add({});
  });

  test("pings go to the agent's owner only, and nowhere without a linked phone", async () => {
    await Effect.runPromise(watcher.check('lab'));
    add({
      projects: [{ projectId: 'p', title: 'web' }],
      threads: [{ threadId: 't', projectId: 'p', title: 't', payload: PAYLOADS.user }],
      runs: [{ runId: 'r', threadId: 't', status: 'completed', requestedAt: ago(1200), completedAt: ago(600) }],
    });
    await Effect.runPromise(watcher.check('lab'));
    expect(sent.map((p) => p.person)).toEqual(['sara@example.com']); // hers, nobody else's
    sent.length = 0;
    t.hub.push.update('sara@example.com', { device_key: '' });
    await Effect.runPromise(watcher.check('lab'));
    add({ runs: [{ runId: 'r2', threadId: 't', status: 'completed', requestedAt: ago(900), completedAt: ago(1) }] });
    await Effect.runPromise(watcher.check('lab'));
    expect(sent).toEqual([]); // no phone linked: nothing sent
  });

  test('finished chats and new requests ping once', async () => {
    const question = { requestId: 'q1', questions: [{ question: 'Which region?', options: [{ label: 'eu' }] }] };
    await Effect.runPromise(watcher.check('lab')); // starts from now: no backlog
    add({
      projects: [{ projectId: 'p', title: 'web' }],
      threads: [
        { threadId: 'asks', projectId: 'p', title: 'asks', payload: PAYLOADS.user },
        { threadId: 'done', projectId: 'p', title: 'done', payload: PAYLOADS.user },
        { threadId: 'worker', projectId: 'p', title: 'worker', payload: PAYLOADS.mcp },
      ],
      runs: [
        { runId: 'r1', threadId: 'asks', status: 'completed', requestedAt: ago(120), completedAt: ago(5) },
        { runId: 'r2', threadId: 'done', status: 'completed', requestedAt: ago(1200), completedAt: ago(600) },
        { runId: 'r3', threadId: 'worker', status: 'completed', requestedAt: ago(1100), completedAt: ago(700) },
      ],
      messages: [
        {
          messageId: 'm1',
          threadId: 'asks',
          runId: 'r1',
          role: 'assistant',
          createdAt: ago(5),
          payload: { text: 'Ship it?' },
        },
        {
          messageId: 'm2',
          threadId: 'done',
          runId: 'r2',
          role: 'assistant',
          createdAt: ago(600),
          payload: { text: 'Done.' },
        },
      ],
      requests: [
        {
          runtimeRequestId: 'q1',
          threadId: 'asks',
          kind: 'user_input',
          status: 'pending',
          createdAt: ago(1),
          payload: {},
        },
      ],
      turnItems: [{ turnItemId: 'i1', threadId: 'asks', ordinal: 1, type: 'user_input_request', payload: question }],
    });
    await Effect.runPromise(watcher.check('lab'));
    await Effect.runPromise(watcher.check('lab')); // nothing new since
    expect(sent.map((p) => [p.kind, p.body])).toEqual([
      ['reply', 'Ship it?'],
      ['done', 'Done.'],
      ['question', 'Which region?\n1️⃣ eu'],
    ]);
  });

  test("the check chats agentlab answers itself never ping, while the owner's own approvals still do", async () => {
    const ask = (id: string, thread: string) => ({
      runtimeRequestId: id,
      threadId: thread,
      kind: 'command',
      status: 'pending',
      createdAt: ago(1),
      payload: {},
    });
    await Effect.runPromise(watcher.check('lab')); // starts from now: no backlog
    add({
      projects: [
        { projectId: 'checks', title: 'My renamed checks', workspaceRoot: CHECKS },
        { projectId: 'p', title: 'Watch checks', workspaceRoot: '/work/web' }, // the title alone proves nothing
      ],
      threads: [
        { threadId: 'check', projectId: 'checks', title: 'Checks #1', payload: PAYLOADS.mcp },
        { threadId: 'mine', projectId: 'p', title: 'mine', payload: PAYLOADS.user },
      ],
      runs: [
        { runId: 'r1', threadId: 'check', status: 'failed', requestedAt: ago(30), completedAt: ago(10) },
        { runId: 'r2', threadId: 'mine', status: 'failed', requestedAt: ago(30), completedAt: ago(10) },
      ],
      requests: [ask('q1', 'check'), ask('q2', 'mine')],
    });
    await Effect.runPromise(watcher.check('lab'));
    expect(sent.map((p) => [p.kind, p.subtitle])).toEqual([
      ['failed', 'mine'],
      ['approval', 'mine'],
    ]);
  });

  test('a usage-limit stop is a pause, not a failure, and sends nothing', async () => {
    const pool = 'API Error: ... all 2 accounts are at their quota or rate limit. Quota resets in 2h 37m.';
    const limit = { failure: { class: 'usage_limit', message: 'Claude API rate limit reached.', resetAt: null } };
    await Effect.runPromise(watcher.check('lab'));
    add({
      projects: [{ projectId: 'p', title: 'web' }],
      threads: [
        { threadId: 'paused', projectId: 'p', title: 'paused', payload: PAYLOADS.user },
        { threadId: 'broke', projectId: 'p', title: 'broke', payload: PAYLOADS.user },
      ],
      runs: [
        { runId: 'r1', threadId: 'paused', status: 'failed', requestedAt: ago(20), completedAt: ago(10) },
        { runId: 'r2', threadId: 'broke', status: 'failed', requestedAt: ago(20), completedAt: ago(10) },
      ],
      messages: [
        {
          messageId: 'm1',
          threadId: 'paused',
          runId: 'r1',
          role: 'assistant',
          createdAt: ago(10),
          payload: { text: pool },
        },
      ],
      turnItems: [
        { turnItemId: 'e1', threadId: 'paused', ordinal: 1, type: 'error', payload: { runId: 'r1', ...limit } },
        {
          turnItemId: 'e2',
          threadId: 'broke',
          ordinal: 1,
          type: 'error',
          payload: { runId: 'r2', failure: { class: 'provider_error', message: 'boom' } },
        },
      ],
    });
    await Effect.runPromise(watcher.check('lab'));
    expect(sent.map((p) => p.title)).toEqual(['❌ Failed · lab']); // only the real failure
    expect(watcher.jobs.get('lab')?.size ?? 0).toBe(0);
  });
});

// on a clock of the test's own: each look says what time it is
describe('how soon a ping goes', () => {
  const PERSON = 'sara@example.com';
  let pinged: Ping[];
  beforeEach(() => {
    pinged = [];
    t.hub.push.update(PERSON, { device_key: 'sarakey' });
    add({ projects: [{ projectId: 'p', title: 'web' }] });
  });

  const process_ = (more: Pick<WatcherOptions, 'changed'> = {}) => {
    const made = watcherOf(
      t.hub.t3,
      () => PERSON,
      (p) => {
        pinged.push(p);
        return Promise.resolve();
      },
    );
    return Object.keys(more).length
      ? Effect.runSync(
          Effect.service(PushWatcherService).pipe(
            Effect.provide(
              PushWatcherService.layer({
                t3: t.hub.t3,
                owner: () => PERSON,
                webPush: (d) => t.background.webPush(d),
                ...more,
              }).pipe(Layer.provide(t.hub.pushLayer)),
            ),
          ),
        )
      : made;
  };
  const start = Date.now();
  const iso = (seconds: number) => new Date(start + seconds * 1000).toISOString();
  const look = (watcher: WatcherApi, seconds: number) =>
    Effect.runPromise(watcher.check('lab', start + seconds * 1000));
  const kinds = () => pinged.map((p) => [p.kind, p.subtitle]);

  const chat = (id: string, lead?: string): T3Rows => ({
    threads: [
      {
        threadId: id,
        projectId: 'p',
        title: id,
        payload: lead ? { ...PAYLOADS.subagent, lineage: { parentThreadId: lead, rootThreadId: lead } } : PAYLOADS.user,
      },
    ],
  });
  const ran = (id: string, thread: string, from: number, to: number | null): T3Rows => ({
    runs: [
      {
        runId: id,
        threadId: thread,
        status: to === null ? 'running' : 'completed',
        requestedAt: iso(from),
        completedAt: to === null ? null : iso(to),
      },
    ],
  });

  // a run still going ends, as T3 writes it: the same row
  const ends = (id: string, at: number): void => {
    const client = new Database(db);
    client.run("update orchestration_v2_projection_runs set status = 'completed', completed_at = ? where run_id = ?", [
      iso(at),
      id,
    ]);
    client.close();
  };

  test('a finished chat goes within seconds, whatever another chat’s workers do', async () => {
    const watcher = process_();
    await look(watcher, 0);
    add(chat('mine'));
    add(chat('other'));
    add(chat('theirs', 'other'));
    add(ran('r1', 'theirs', 1, null));
    add(ran('r2', 'mine', 1, 100));
    await look(watcher, 101);
    expect(kinds()).toEqual([]); // a follow-up may still be queued
    await look(watcher, 103);
    expect(kinds()).toEqual([['done', 'mine']]);
  });

  test('a chat waits for its own workers, then goes at once when it has had their reports', async () => {
    const watcher = process_();
    await look(watcher, 0);
    add(chat('lead'));
    add(chat('helper', 'lead'));
    add(ran('h1', 'helper', 2, 50));
    add(ran('r1', 'lead', 1, 10));
    await look(watcher, 40);
    expect(kinds()).toEqual([]); // ended before its helper did: the report is still to come
    add(ran('r2', 'lead', 51, 90));
    await look(watcher, 93);
    expect(kinds()).toEqual([['done', 'lead']]);
  });

  test('a worker that ends long after its chat does not send the old answer: the report wakes the chat first', async () => {
    const watcher = process_();
    await look(watcher, 0);
    add(chat('lead'));
    add(chat('helper', 'lead'));
    add(ran('r1', 'lead', 1, 10));
    add(ran('h1', 'helper', 2, null));
    await look(watcher, 400);
    ends('h1', 500);
    await look(watcher, 500); // the report has not woken the chat yet
    expect(kinds()).toEqual([]);
    add(ran('r2', 'lead', 501, 540));
    await look(watcher, 543);
    expect(kinds()).toEqual([['done', 'lead']]);
    expect(pinged[0]?.at).toBe(start + 540 * 1000);
  });

  test("the answer to a person's message goes at once while workers run, and their reports make one ping more", async () => {
    const watcher = process_();
    await look(watcher, 0);
    add(chat('lead'));
    add(chat('helper', 'lead'));
    add(ran('h1', 'helper', 2, null));
    add(ran('h2', 'helper', 3, null));
    const asked = ran('r1', 'lead', 1, 70);
    add({
      runs: (asked.runs ?? []).map((r) => ({ ...r, payload: { userMessageId: 'm1' } })),
      messages: [
        {
          messageId: 'm1',
          threadId: 'lead',
          role: 'user',
          createdAt: iso(1),
          payload: { createdBy: 'user', text: 'Go' },
        },
      ],
    });
    await look(watcher, 73);
    await look(watcher, 80);
    expect(kinds()).toEqual([['done', 'lead']]);
    ends('h1', 200);
    add(ran('r2', 'lead', 201, 270));
    await look(watcher, 280);
    expect(kinds()).toHaveLength(1); // one worker still runs
    ends('h2', 400);
    add(ran('r3', 'lead', 401, 410));
    await look(watcher, 413);
    expect(kinds()).toEqual([
      ['done', 'lead'],
      ['done', 'lead'],
    ]);
  });

  test('a chat that ends on a question asks at once, while its own workers still run', async () => {
    const watcher = process_();
    await look(watcher, 0);
    add(chat('lead'));
    add(chat('helper', 'lead'));
    add(ran('h1', 'helper', 2, null));
    add(ran('r1', 'lead', 1, 10));
    add({
      messages: [
        {
          messageId: 'm1',
          threadId: 'lead',
          runId: 'r1',
          role: 'assistant',
          createdAt: iso(10),
          payload: { text: 'Ship it?' },
        },
      ],
    });
    await look(watcher, 11);
    expect(kinds()).toEqual([['reply', 'lead']]);
    await look(watcher, 13);
    expect(kinds()).toHaveLength(1);
  });

  test('a chat still settling when the hub restarts is pinged once', async () => {
    const first = process_();
    await look(first, 0);
    add(chat('lead'));
    add(chat('helper', 'lead'));
    add(ran('h1', 'helper', 2, 120));
    add(ran('r1', 'lead', 1, 100));
    add(chat('quick'));
    add(ran('q1', 'quick', 1, 90));
    await look(first, 110);
    expect(kinds()).toEqual([['done', 'quick']]); // lead settles; the hub stops here
    const restarted = process_();
    await look(restarted, 400);
    await look(restarted, 402);
    expect(kinds()).toEqual([
      ['done', 'quick'],
      ['done', 'lead'],
    ]);
  });

  test('a question is never held by the hourly cap', async () => {
    const watcher = process_();
    await look(watcher, 0);
    for (let i = 0; i <= HOURLY_CAP; i++) {
      add(chat(`c${i}`));
      add({
        runs: [{ runId: `r${i}`, threadId: `c${i}`, status: 'failed', requestedAt: iso(1), completedAt: iso(2) }],
      });
    }
    add(chat('asks'));
    add({
      requests: [
        {
          runtimeRequestId: 'q1',
          threadId: 'asks',
          kind: 'command',
          status: 'pending',
          createdAt: iso(3),
          payload: {},
        },
      ],
    });
    await look(watcher, 4);
    expect([pinged.length, pinged.at(-1)?.kind]).toEqual([HOURLY_CAP + 1, 'approval']);
  });

  test('a write in the agent is looked at once; an agent with no feed is left to the poll', async () => {
    let state = 'a';
    let asked = 0;
    const watcher = process_({
      changed: (_agent, seen) => {
        asked++;
        return state ? Promise.resolve(state === seen ? seen : state) : Promise.reject(new Error('404'));
      },
    });
    const followed = () => Effect.runPromise(watcher.follow('lab'));
    expect(await followed()).toBe(true);
    expect(watcher.status.get('lab')).toBe('watching');
    state = '';
    expect(await followed()).toBe(false);
    expect(asked).toBe(2);
  });
});

describe('browser pushes', () => {
  const SUB = { endpoint: 'https://push.example.com/send/lab', keys: { p256dh: 'x'.repeat(12), auth: 'x'.repeat(12) } };
  let pinged: Ping[];
  let watcher: WatcherApi;
  beforeEach(() => {
    pinged = [];
    Effect.runSync(t.hub.push.subscribe('sara@example.com', SUB));
    watcher = watcherOf(
      t.hub.t3,
      () => 'sara@example.com',
      (p) => {
        pinged.push(p);
        return Promise.resolve();
      },
    );
    add({});
  });

  const failed = (ids: string[]): T3Rows => ({
    projects: [{ projectId: 'p', title: 'web' }],
    threads: ids.map((id) => ({ threadId: id, projectId: 'p', title: `chat ${id}`, payload: PAYLOADS.user })),
    runs: ids.map((id) => ({
      runId: `r-${id}`,
      threadId: id,
      status: 'failed',
      requestedAt: ago(30),
      completedAt: ago(10),
    })),
  });

  test('a finished chat reaches the browser with its title and no words of the chat, with no iPhone or a muted one', async () => {
    t.hub.push.update('sara@example.com', { device_key: 'sarakey', muted: true });
    await Effect.runPromise(watcher.check('lab'));
    add(failed(['a']));
    await Effect.runPromise(watcher.check('lab'));
    await Effect.runPromise(watcher.check('lab'));
    expect(pinged).toEqual([]);
    expect(t.background.pushes.map((p) => [p.person, p.case, p.message['title'], p.message['body']])).toEqual([
      ['sara@example.com', 'chat/a', '❌ Failed · lab', 'chat a'],
    ]);
  });

  test('the hourly cap holds browsers and the iPhone alike', async () => {
    t.hub.push.update('sara@example.com', { device_key: 'sarakey' });
    await Effect.runPromise(watcher.check('lab'));
    add(failed(Array.from({ length: HOURLY_CAP + 5 }, (_, i) => `c${i}`)));
    await Effect.runPromise(watcher.check('lab'));
    expect([pinged.length, t.background.pushes.length]).toEqual([HOURLY_CAP, HOURLY_CAP]);
  });
});

describe('notes an agent sends its owner', () => {
  const SUB = { endpoint: 'https://push.example.com/send/lab', keys: { p256dh: 'x'.repeat(12), auth: 'x'.repeat(12) } };
  const PERSON = 'sara@example.com';
  let pinged: Ping[];
  let waiting: Note[];
  let taken: [string, Outcome][];
  let answers: boolean; // whether the agent hears what came of a note
  let watcher: WatcherApi;
  beforeEach(() => {
    pinged = [];
    waiting = [];
    taken = [];
    answers = true;
    watcher = watcherOf(
      t.hub.t3,
      () => PERSON,
      (p) => {
        pinged.push(p);
        return Promise.resolve();
      },
      {
        page: (p) => `https://hub.example.com/agents/${p}`,
        notes: {
          pending: () => Promise.resolve([...waiting]),
          taken: (_p, id, outcome) => {
            if (!answers) return Promise.reject(new Error('the agent restarts'));
            taken.push([id, outcome]);
            waiting = waiting.filter((n) => n.id !== id);
            return Promise.resolve();
          },
        },
      },
    );
    t.hub.push.update(PERSON, { device_key: 'sarakey' });
    add({});
  });

  const note = (more: Partial<Note> = {}): Note => ({
    id: 'n1',
    thread: 'mine',
    title: '',
    text: 'The deploy is live.',
    urgent: false,
    quiet: false,
    link: '',
    created: Date.now() - 700_000,
    ...more,
  });

  const finished: T3Rows = {
    projects: [{ projectId: 'p', title: 'web' }],
    threads: [
      { threadId: 'mine', projectId: 'p', title: 'mine', payload: PAYLOADS.user },
      { threadId: 'other', projectId: 'p', title: 'other', payload: PAYLOADS.user },
    ],
    runs: [
      { runId: 'r1', threadId: 'mine', status: 'completed', requestedAt: ago(1200), completedAt: ago(600) },
      { runId: 'r2', threadId: 'other', status: 'completed', requestedAt: ago(1200), completedAt: ago(600) },
    ],
  };

  test('goes to the owner’s iPhone and browsers once, and its chat’s run pings no second time', async () => {
    Effect.runSync(t.hub.push.subscribe(PERSON, SUB));
    await Effect.runPromise(watcher.check('lab'));
    add(finished);
    waiting = [note({ quiet: true })];
    answers = false;
    await expect(Effect.runPromise(watcher.check('lab'))).rejects.toThrow('the agent restarts');
    answers = true;
    await Effect.runPromise(watcher.check('lab'));
    await Effect.runPromise(watcher.check('lab'));
    expect(taken).toEqual([['n1', { phone: 'sent', browsers: 1, finished: 'every' }]]);
    expect(pinged.map((p) => [p.kind, p.title, p.body, p.level])).toEqual([
      ['note', '🔔 lab', 'The deploy is live.', 'passive'],
      ['done', '✅ Done · lab', 'Finished.', 'active'], // the other chat's alone
    ]);
    expect(t.background.pushes.map((p) => [p.case, p.message['silent']])).toEqual([
      ['note/n1', true],
      ['chat/other', undefined],
    ]);
  });

  test('“when the agent says so” stops finished pushes, not failures, and notes still go', async () => {
    t.hub.push.update(PERSON, { finished: 'agent' });
    await Effect.runPromise(watcher.check('lab'));
    add(finished);
    add({ runs: [{ runId: 'r3', threadId: 'other', status: 'failed', requestedAt: ago(30), completedAt: ago(10) }] });
    add({
      threads: [{ threadId: 'third', projectId: 'p', title: 'third', payload: PAYLOADS.user }],
      runs: [{ runId: 'r4', threadId: 'third', status: 'interrupted', requestedAt: ago(1200), completedAt: ago(600) }],
    });
    waiting = [note({ urgent: true, title: 'Ship', link: 'https://example.com/pr/1' })];
    await Effect.runPromise(watcher.check('lab'));
    expect(pinged.map((p) => [p.kind, p.title, p.level])).toEqual([
      ['note', '🔔 Ship', 'timeSensitive'],
      ['failed', '❌ Failed · lab', 'timeSensitive'],
    ]);
    expect(pinged[0]?.url).toBe('https://example.com/pr/1');
    expect(taken[0]?.[1].finished).toBe('agent');
  });

  test('says when the phone is muted or nothing is linked, and links to the agent’s page with no chat', async () => {
    t.hub.push.update(PERSON, { muted: true });
    waiting = [note()];
    await Effect.runPromise(watcher.check('lab'));
    expect(taken).toEqual([['n1', { phone: 'muted', browsers: 0, finished: 'every' }]]);

    t.hub.push.update(PERSON, { muted: false, device_key: '' });
    Effect.runSync(t.hub.push.subscribe(PERSON, SUB));
    waiting = [note({ id: 'n2', thread: '' })];
    await Effect.runPromise(watcher.check('lab'));
    expect(taken[1]).toEqual(['n2', { phone: 'none', browsers: 1, finished: 'every' }]);
    expect(t.background.pushes.at(-1)?.message['url']).toBe('https://hub.example.com/agents/lab');
    expect(t.hub.push.history(PERSON)[0]).toMatchObject({ kind: 'note', body: 'The deploy is live.', ok: true });
    expect(pinged).toEqual([]);
  });
});

describe("an agent's T3 through its Accounts app", () => {
  const HOST = { id: 'host', owner: 'admin@example.com', upstream: 'http://10.207.0.1', publish: { t3: 7181 } };

  test("a round asks the host agent's Accounts app and pings its owner, the first admin, linked to the chat", async () => {
    editCluster(t, (conf) => {
      conf['host_agent'] = { ...HOST, host: true };
    });
    t.hub.push.update('admin@example.com', { device_key: 'adminkey' });
    const host = t3Db(t, 'on-the-host');
    t.up.t3['host'] = { db: host, environment: 'env-h' };
    const sent: Ping[] = [];
    const watcher = watcherOf(
      t.hub.t3,
      (id) => ownerOf(t.hub.cluster(), id),
      (p) => {
        sent.push(p);
        return Promise.resolve();
      },
    );
    addT3(host, {});
    expect(agentIds(t.hub.cluster())).toContain('host');
    await Effect.runPromise(watcher.round(agentIds(t.hub.cluster())));
    expect(watcher.status.get('host')).toBe('watching'); // started from now
    for (let i = 0; i < 100 && !t.hub.t3.environment('host'); i++) await Bun.sleep(5); // its ids, asked behind it
    addT3(host, {
      projects: [{ projectId: 'p', title: 'agentlab' }],
      threads: [
        { threadId: 'mine', projectId: 'p', title: 'fix pings', payload: PAYLOADS.user },
        { threadId: 'check', projectId: 'p', title: 'checks', payload: PAYLOADS.mcp },
      ],
      runs: [
        { runId: 'r1', threadId: 'mine', status: 'failed', requestedAt: ago(30), completedAt: ago(10) },
        { runId: 'r2', threadId: 'check', status: 'failed', requestedAt: ago(30), completedAt: ago(10) },
      ],
    });
    await Effect.runPromise(watcher.round(agentIds(t.hub.cluster())));
    expect(watcher.status.get('host')).toBe('watching');
    // the owner's chat alone: its worker chat (a check) is filtered as an agent's are
    expect(sent.map((p) => [p.person, p.title, p.url])).toEqual([
      ['admin@example.com', '❌ Failed · host', 't3code://threads/env-h/mine'],
    ]);
  });

  test('an Accounts app that does not answer fails the poll, and the next poll asks again', async () => {
    let up = false;
    const host = t3Db(t, 'on-the-host');
    const files = activityOf(
      () => Promise.reject(new Error('not asked here')),
      () => Promise.resolve([]),
      (_id, ask) => {
        if (!up) return Promise.reject(new Error('host is not reachable right now'));
        return Promise.resolve(runtime.watch.output.parse(readSync(host, (db) => watch(db, ask, CHECKS))));
      },
    );
    addT3(host, {});
    const watcher = watcherOf(
      files,
      () => 'admin@example.com',
      () => Promise.resolve(),
    );
    await Effect.runPromise(watcher.round(['host']));
    expect(watcher.status.get('host')).toBe('Error: host is not reachable right now');
    up = true;
    await Effect.runPromise(watcher.round(['host']));
    expect(watcher.status.get('host')).toBe('watching');
  });
});
