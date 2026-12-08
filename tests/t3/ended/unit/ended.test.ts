// How a chat's turn ended: a restart's cut (carried on), its owner's stop (final), or too fresh to tell (unsure). One
// rule for Docket's runs and the companion's tasks.
import { describe, expect, test } from 'bun:test';
import type { TurnRead } from '../../../../packages/t3/src/db/turns.ts';
import { endedBy, endedHow, RESTART_CUT_S, stopCause, turnOf } from '../../../../packages/t3/src/ended.ts';

const START = Date.parse('2026-12-01T12:00:00.000Z') / 1000;

describe('how a run ended', () => {
  const run = (status: string, requested: number, ended: number) => ({ status, requested, ended });

  test('cancelled or interrupted around a restart, having been asked before it, is a cut', () => {
    expect(endedHow(run('interrupted', START - 600, START - 5), START)).toBe('restart_cut');
    expect(endedHow(run('cancelled', START - 600, START + RESTART_CUT_S), START)).toBe('restart_cut');
  });

  test('anything else cancelled or interrupted is someone’s stop: past the window, asked after the start, or no start known', () => {
    expect(endedHow(run('interrupted', START - 600, START + RESTART_CUT_S + 1), START)).toBe('owner_stopped');
    expect(endedHow(run('interrupted', START - 600, START - RESTART_CUT_S - 1), START)).toBe('owner_stopped');
    expect(endedHow(run('interrupted', START + 1, START + 30), START)).toBe('owner_stopped');
    expect(endedHow(run('interrupted', START - 600, START - 5), 0)).toBe('owner_stopped');
  });

  test('completed is finished, failed is failed, unless a usage limit stopped it', () => {
    expect(endedHow(run('completed', 1, 2), START)).toBe('finished');
    expect(endedHow(run('failed', 1, 2), START)).toBe('failed');
    expect(endedHow(run('completed', 1, 2), START, true)).toBe('limit');
    expect(endedHow(run('rolled_back', 1, 2), START)).toBe('failed');
  });
});

describe('who ended a turn', () => {
  const stop = (ended: number) => ({ state: 'owner_stopped' as const, ended });

  test('a stop after T3’s start and under RESTART_CUT_S ago is unsure; later, or with no start known, the owner', () => {
    expect(endedBy(stop(START + 10), START, START + 11)).toBe('unsure');
    expect(endedBy(stop(START + 10), START, START + 10 + RESTART_CUT_S)).toBe('owner');
    expect(endedBy(stop(START + 10), 0, START + 11)).toBe('owner');
    expect(endedBy(stop(START - 10), START, START + 1)).toBe('owner');
  });

  test('a restart’s cut is the restart; a turn that settled any other way finished', () => {
    expect(endedBy({ state: 'restart_cut', ended: START + 5 }, START, START + 6)).toBe('restart');
    expect(endedBy({ state: 'finished', ended: START + 5 }, START, START + 6)).toBe('finished');
    expect(endedBy({ state: 'limit', ended: START + 5 }, START, START + 6)).toBe('finished');
  });
});

describe('who stopped a run, when only its end is known (the companion’s interrupted chats)', () => {
  test('within RESTART_CUT_S of the start, before or after it, is the restart', () => {
    expect(stopCause({ ended: START - RESTART_CUT_S }, START, START + 600)).toBe('restart');
    expect(stopCause({ ended: START + RESTART_CUT_S }, START, START + 600)).toBe('restart');
  });

  test('after the start and under RESTART_CUT_S ago is unsure; past that, the owner', () => {
    expect(stopCause({ ended: START + RESTART_CUT_S + 10 }, START, START + RESTART_CUT_S + 20)).toBe('unsure');
    expect(stopCause({ ended: START + RESTART_CUT_S + 10 }, START, START + 2 * RESTART_CUT_S + 10)).toBe('owner');
  });

  test('long before the start, or with no start known, is the owner', () => {
    expect(stopCause({ ended: START - RESTART_CUT_S - 1 }, START, START + 1)).toBe('owner');
    expect(stopCause({ ended: START + 5 }, 0, START + 6)).toBe('owner');
  });

  test('a run asked after the start is never the restart’s, however close its stop', () => {
    expect(stopCause({ ended: START + 30, requested: START + 1 }, START, START + 600)).toBe('owner');
    expect(stopCause({ ended: START + 30, requested: START + 1 }, START, START + 31)).toBe('unsure');
  });
});

describe('a turn as a read shows it', () => {
  const read = (over: Partial<TurnRead>): TurnRead => ({
    ran: true,
    run: 'r1',
    status: 'interrupted',
    requested: START - 600,
    ended: START - 5,
    limit: false,
    continuation: false,
    byOwner: false,
    going: [],
    activity: START - 5,
    gone: '',
    ...over,
  });

  test('a run going is running whatever the newest settled one says; no run at all is none', () => {
    expect(turnOf(read({ going: [{ thread: 't', status: 'running' }] }), START).state).toBe('running');
    expect(turnOf(read({ ran: false, run: '', status: '' }), START).state).toBe('none');
  });

  test('the newest run’s end, judged against T3’s start, without the read’s own facts', () => {
    const cut = turnOf(read({}), START);
    expect(cut).toMatchObject({ state: 'restart_cut', run: 'r1', ended: START - 5 });
    expect('requested' in cut || 'limit' in cut || 'ran' in cut).toBe(false);
    expect(turnOf(read({ requested: START + 1, ended: START + 30 }), START).state).toBe('owner_stopped');
    expect(turnOf(read({ status: 'completed', limit: true }), START).state).toBe('limit');
  });
});
