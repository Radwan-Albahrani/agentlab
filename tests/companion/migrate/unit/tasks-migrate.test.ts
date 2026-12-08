// The first start after the Python companion: what its outbox and turns left pending goes on as jobs, once.
import { bot, fresh, OWNER, t3Quiet, taskAt } from '../../support/harness.ts';
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as cases from '#companion/src/cases.ts';
import { COMP } from '#companion/src/config.ts';
import * as jobs from '#companion/src/jobs.ts';
import * as ledger from '#companion/src/ledger.ts';
import * as outbox from '#companion/src/outbox.ts';
import { reload, state } from '#companion/src/state.ts';
import * as tasks from '#companion/src/tasks.ts';

beforeEach(async () => {
  await fresh();
  t3Quiet();
});
afterEach(() => {
  COMP.storeDelete(['task:C_TECH:300.1', 'task:D_OWNER:50.1']);
  reload();
  mock.restore();
});

const BOX = 'C_TECH-3001';

// One item of a Python ledger, as bot/ledger.py stored it.
function pyItem(id: string, kind: string, st: string, fields: Record<string, unknown>): Record<string, unknown> {
  return { id, kind, state: st, at: 1796200000.5, updated: 1796200000.5, history: [[st, 1796200000.5, '']], ...fields };
}

// A task row as the Python companion wrote it to companion.db's store (task:<key>).
function pythonTask(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    thread: 'T1',
    title: 'logo',
    route: { project: '/workspace/platform', by: 'default', why: 'nothing named a project' },
    channel: 'C_TECH',
    thread_ts: '300.1',
    outbox: BOX,
    trigger_ts: '300.1',
    line: null,
    start: '2026-12-02T20:00:00.000Z',
    burst_start: '2026-12-02T20:00:00.000Z',
    seen: '2026-12-02T20:01:00.000Z',
    step_from: '2026-12-02T20:00:00.000Z',
    asked: [],
    prs: [],
    workers_said: 0,
    last_status: '',
    last_status_at: 0,
    quiet_since: 0,
    options: {},
    party: { kind: 'owner', user: OWNER },
    turn: { n: 1, by: 'owner', place: 'thread', state: 'running', outcome: '', at: 1796200000, ended: 0 },
    phase: 'working',
    phases: [['working', 1796200000]],
    ...extra,
  };
}

function box(): string {
  const b = join(outbox.OUTBOX, BOX);
  rmSync(b, { recursive: true, force: true });
  mkdirSync(b, { recursive: true });
  return b;
}

function inThread(): unknown[] {
  return bot.messages.filter((m) => m['channel'] === 'C_TECH' && m['thread_ts'] === '300.1');
}

test('unsent outbox items of the Python companion are delivered once', async () => {
  const b = box();
  // what Python left: a send.json it had not taken, an item it recorded but never acted on (it stopped between the
  // two), one waiting for the owner and one waiting for the turn's end (neither goes)
  writeFileSync(
    join(b, 'send.json'),
    JSON.stringify([{ type: 'message', to: 'thread', text: 'Second, from send.json' }]),
  );
  const items = [
    pyItem('1', 'message', 'received', { to: 'thread', label: 'this thread', text: 'First, recorded', files: [] }),
    pyItem('2', 'message', 'awaiting_owner', { to: 'channel', label: '#random', text: 'Waits for you', files: [] }),
    pyItem('3', 'message', 'received', { to: 'requester', label: 'Alex', text: 'After the turn', after: 'turn' }),
  ];
  COMP.storePut({ 'task:C_TECH:300.1': pythonTask({ items, items_rev: 3 }) });
  reload();
  const queued = await outbox.migrateUnsent();
  expect(queued).toEqual(['deliver-C_TECH-300.1-1']);
  const t = taskAt('C_TECH', '300.1');
  expect(ledger.items(t).map((i) => [i.id, i.state, i.text])).toEqual([
    ['1', 'sent', 'First, recorded'],
    ['2', 'awaiting_owner', 'Waits for you'],
    ['3', 'received', 'After the turn'],
    ['4', 'sent', 'Second, from send.json'],
  ]);
  expect(existsSync(join(b, 'send.json'))).toBe(false); // taken: it may hold a password
  expect(inThread()).toHaveLength(2);
  expect(await outbox.migrateUnsent()).toEqual([]); // a second start: nothing again
  expect(inThread()).toHaveLength(2);
  expect(jobs.inlineRuns().map((r) => r.id)).toEqual(['deliver-C_TECH-300.1-1', 'deliver-C_TECH-300.1-4']);
});

test('a review.json the Python companion had moved aside is not handed over again', async () => {
  const b = box();
  writeFileSync(join(b, 'review-1796200000123456789.json'), JSON.stringify({ findings: [] }));
  COMP.storePut({
    'task:C_TECH:300.1': pythonTask({ review: { id: 'org/p#1', url: 'https://github.com/org/p/pull/1' } }),
  });
  reload();
  expect(await outbox.migrateUnsent()).toEqual([]);
  expect(jobs.inlineRuns()).toEqual([]);
});

test('a message that waited for a turn that had ended goes on as a turn job, once', async () => {
  const followed: string[] = [];
  spyOn(tasks, 'followUp').mockImplementation((_t, text) => {
    followed.push(text);
    return Promise.resolve();
  });
  const asked: string[] = [];
  spyOn(cases, 'ask').mockImplementation((_t, text) => {
    asked.push(text);
    return Promise.resolve();
  });
  const ended = {
    n: 2,
    by: 'colleague',
    place: 'thread',
    state: 'ended',
    outcome: 'answered',
    at: 1796200000,
    ended: 1796200100,
  };
  COMP.storePut({
    'task:C_TECH:300.1': pythonTask({
      party: { kind: 'colleague', user: 'U_ALEX' },
      turn: ended,
      phase: 'answered',
      queue: [{ by: 'U_ALEX', text: 'and the logo?', files: null, ts: '300.9' }],
    }),
    'task:D_OWNER:50.1': pythonTask({
      channel: 'D_OWNER',
      thread_ts: '50.1',
      outbox: 'req-1',
      turn: ended,
      phase: 'answered',
      queue: [{ by: OWNER, text: 'send it now', files: null, ts: '50.9' }],
    }),
  });
  reload();
  expect((await tasks.migrateTurns()).sort()).toEqual(['C_TECH:300.1', 'D_OWNER:50.1']);
  const { settled } = await import('#companion/src/later.ts');
  await settled();
  expect(followed).toEqual(['and the logo?']);
  expect(asked).toEqual(['send it now']);
  expect(await tasks.migrateTurns()).toEqual([]); // taken off the queue: never twice
});

test('a running turn of the Python companion is left to the sensing pass', async () => {
  COMP.storePut({
    'task:C_TECH:300.1': pythonTask({ queue: [{ by: 'U_ALEX', text: 'later', files: null, ts: '9' }] }),
  });
  reload();
  expect(await tasks.migrateTurns()).toEqual([]); // its turn's end sends what waited
  expect(state.tasks['C_TECH:300.1']?.queue).toHaveLength(1);
});
