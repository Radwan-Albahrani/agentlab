import { describe, expect, test } from 'bun:test';
import {
  freshMonitor,
  MONITOR_STATES,
  monitorMachine,
  monitorState,
  moveMonitor,
  restoreMonitor,
  type MonitorContext,
  type MonitorEvent,
  type MonitorState,
} from './monitor-machine.ts';

const EVENTS: MonitorEvent[] = [
  { type: 'validate' },
  { type: 'valid' },
  { type: 'invalid', why: 'no such tool' },
  { type: 'quiet' },
  { type: 'fired' },
  { type: 'missed', why: 'timed out' },
  { type: 'mute', by: 'the owner', why: '' },
  { type: 'noise', why: 'deploy chatter' },
  { type: 'unmute' },
  { type: 'retire' },
];

const LIVE = {
  quiet: 'quiet',
  fired: 'firing',
  mute: 'disabled',
  noise: 'disabled',
  retire: 'disabled',
} as const;

const MATRIX: [MonitorState, Partial<MonitorContext>, Partial<Record<MonitorEvent['type'], MonitorState>>][] = [
  ['proposed', {}, { validate: 'validating', retire: 'disabled' }],
  ['validating', {}, { valid: 'armed', invalid: 'disabled', retire: 'disabled' }],
  ['armed', {}, { ...LIVE, missed: 'armed' }],
  ['quiet', {}, { ...LIVE, missed: 'quiet' }],
  ['firing', {}, { ...LIVE, missed: 'firing' }],
  ['disabled', { disabled: 'muted' }, { unmute: 'armed', retire: 'disabled' }],
];

const at = (state: MonitorState, ctx: Partial<MonitorContext> = {}) =>
  restoreMonitor(state, { ...freshMonitor().context, ...ctx });
const run = (events: MonitorEvent[], from = freshMonitor()) => events.reduce(moveMonitor, from);

describe('the monitor machine', () => {
  test('it knows every state it keeps, and the matrix tries each', () => {
    expect(new Set(Object.keys(monitorMachine.config.states ?? {}))).toEqual(new Set(MONITOR_STATES));
    expect(new Set(MATRIX.map(([s]) => s))).toEqual(new Set(MONITOR_STATES));
  });

  for (const [state, ctx, allowed] of MATRIX) {
    test(`${state}: takes only its events, each to its state`, () => {
      for (const event of EVENTS) {
        const target = allowed[event.type];
        if (target)
          expect([event.type, monitorState(moveMonitor(at(state, ctx), event))]).toEqual([event.type, target]);
        else expect(() => moveMonitor(at(state, ctx), event)).toThrow(`a monitor ${state} cannot take ${event.type}`);
      }
    });
  }

  test('validated, ticks quiet and firing, misses counted until a tick reads it again', () => {
    const armed = run([{ type: 'validate' }, { type: 'valid' }]);
    const missed = run(
      [
        { type: 'missed', why: 'a' },
        { type: 'missed', why: 'b' },
      ],
      armed,
    );
    expect([monitorState(missed), missed.context.missed, missed.context.why]).toEqual(['armed', 2, 'b']);
    expect(moveMonitor(missed, { type: 'fired' }).context.missed).toBe(0);
  });

  test('disabled says why; only a mute or noise comes back, never a monitor that failed validation', () => {
    const invalid = run([{ type: 'validate' }, { type: 'invalid', why: 'the tool takes no `query`' }]);
    expect(invalid.context).toEqual({ disabled: 'invalid', why: 'the tool takes no `query`', missed: 0 });
    expect(() => moveMonitor(invalid, { type: 'unmute' })).toThrow();
    const muted = moveMonitor(at('firing'), { type: 'mute', by: 'the owner', why: 'known flake' });
    expect(muted.context.why).toBe('muted by the owner: known flake');
    expect(monitorState(moveMonitor(at('disabled', { disabled: 'noise' }), { type: 'unmute' }))).toBe('armed');
    expect(() => moveMonitor(at('disabled', { disabled: 'watch_over' }), { type: 'unmute' })).toThrow();
  });
});
