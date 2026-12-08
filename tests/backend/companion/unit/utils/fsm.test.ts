// Every lifecycle is an explicit machine: named states, listed moves, anything else refused (src/fsm.ts).
import { fresh, ROUTE } from '../../../support/companion/harness.ts';
import { beforeEach, expect, test } from 'bun:test';
import { CALL_STATUS, STATUS_DUE } from '@agentlab/platform/chat/whatsapp/machines';
import { ASK, CHANNEL, DRAFT, IllegalStateError, Machine, POLL } from '#backend/src/companion/fsm.ts';
import * as machine from '#backend/src/companion/machine.ts';
import { newTask } from '#backend/src/companion/state.ts';

beforeEach(fresh);

test('a move the machine does not list is refused', () => {
  const s = DRAFT.to(DRAFT.first('pending'), 'posted');
  expect(() => DRAFT.to(s, 'discarded')).toThrow(IllegalStateError); // a posted update is not thrown away
  expect(() => ASK.of('maybe')).toThrow(IllegalStateError);
  expect(() => ASK.of(null)).toThrow(IllegalStateError); // a record with no state at all
  expect(() => POLL.first('paused' as never)).toThrow(IllegalStateError);
  // @ts-expect-error -- a move to a state the machine never names, which its types refuse too
  expect(() => new Machine('broken', { a: ['b'] })).toThrow(IllegalStateError);
});

// The Machine behaviour table, the same in host, cli and companion tests and the hub's: [state, new, what to()
// returns, or the IllegalStateError it raises; '' for any message]
const TABLE_MOVES = { idle: ['running'], running: ['done', 'idle'], done: [] } as const;
const TABLE: [string, string, string | null, string | null][] = [
  ['idle', 'running', 'running', null],
  ['running', 'idle', 'idle', null],
  ['idle', 'done', null, 'job: idle -> done'],
  ['done', 'running', null, 'job: done -> running'],
  ['lost', 'idle', null, ''],
];

test.each(TABLE)('the machine behaviour table: %p -> %p', (state, next, returns, error) => {
  const m = new Machine<'idle' | 'running' | 'done'>('job', TABLE_MOVES);
  if (error === null) {
    expect(m.to(state, next as 'idle')).toBe(returns as 'idle');
  } else {
    let raised: unknown = null;
    try {
      m.to(state, next as 'idle');
    } catch (e) {
      raised = e;
    }
    expect(raised).toBeInstanceOf(IllegalStateError);
    if (error) expect((raised as Error).message).toBe(error);
  }
});

test('a draft goes round posted, revising, editing and back', () => {
  let s = DRAFT.first('pending');
  for (const to of ['posted', 'revising', 'editing', 'posted'] as const) s = DRAFT.to(s, to);
  expect(s).toBe('posted');
  expect(DRAFT.can(s, 'editing')).toBe(false);
});

test('an answered question moves the phase at once', () => {
  const t = newTask('C1', '9.1', 'T9', 'x', 'f9', '9.1', null, ROUTE);
  machine.beginTurn(t, 'owner', 'thread');
  machine.setAsking(t, true);
  expect(t.phase).toBe('waiting_answer');
  machine.retakeTurn(t, 'owner', 'thread'); // a message mid-turn: before, the phase stayed waiting_answer
  machine.setAsking(t, false);
  expect(t.phase).toBe('working');
});

test('only a running turn pauses and the pause is the phase', () => {
  const t = newTask('C1', '9.2', 'T9', 'x', 'f9', '9.2', null, ROUTE);
  expect(() => {
    machine.pause(t, 1, null, 'run');
  }).toThrow(IllegalStateError);
  machine.beginTurn(t, 'owner', 'thread');
  machine.pause(t, 1, 99, 'run');
  expect(t.phase).toBe('paused');
  expect(machine.paused(t)?.resumes_at).toBe(99);
  expect(machine.unpause(t)).toBe(true);
  expect(t.phase).toBe('working');
  expect(machine.unpause(t)).toBe(false);
});

test('a channel starts from any state and never jumps to live unseen', () => {
  for (const s of CHANNEL.moves.keys()) {
    for (const start of ['needs_setup', 'paused', 'connecting'] as const) {
      expect(s === start || CHANNEL.can(s, start)).toBe(true);
    }
  }
  for (const [from, to] of [
    ['paused', 'live'],
    ['needs_setup', 'live'],
    ['down', 'pairing'],
  ] as const) {
    expect(() => CHANNEL.to(from, to)).toThrow(IllegalStateError);
  }
  let s = CHANNEL.first('connecting');
  for (const to of ['pairing', 'live', 'down', 'connecting', 'live'] as const) s = CHANNEL.to(s, to);
  expect(s).toBe('live');
});

test("a WhatsApp call's status message ends once, and one due before it shows is sent or called off once", () => {
  for (const end of ['done', 'in_t3', 'answer', 'moved'] as const) {
    expect(CALL_STATUS.to('working', end)).toBe(end);
    for (const again of ['working', 'done', 'in_t3', 'answer', 'moved'] as const) {
      expect(() => CALL_STATUS.to(end, again)).toThrow(IllegalStateError);
    }
  }
  expect(STATUS_DUE.to(STATUS_DUE.to('due', 'sent'), 'off')).toBe('off');
  expect(STATUS_DUE.to('due', 'off')).toBe('off');
  expect(() => STATUS_DUE.to('off', 'sent')).toThrow(IllegalStateError);
  expect(STATUS_DUE.can('off', 'off')).toBe(false);
});
