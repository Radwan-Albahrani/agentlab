// One monitor of a watch as a machine: proposed (the exploration wrote it) -> validating (code checks its tool, its
// arguments and a dry run) -> armed -> quiet or firing on each tick; disabled with a reason (it failed validation, the
// owner muted it, or triage called it noise). Pure; the monitor's row keeps its snapshot.
import type { MonitorState } from '@agentlab/contracts/watch';
import { assign, initialTransition, setup, transition, type SnapshotFrom } from 'xstate';

export { MONITOR_STATES, type MonitorState } from '@agentlab/contracts/watch';
export const DISABLED = ['invalid', 'muted', 'noise', 'watch_over'] as const;
export type Disabled = (typeof DISABLED)[number];

export interface MonitorContext {
  disabled: Disabled | '';
  why: string; // the validation error, or who muted it and why
  missed: number; // ticks in a row that could not read it (shown as missed, never as clear)
}

export type MonitorEvent =
  | { type: 'validate' }
  | { type: 'valid' }
  | { type: 'invalid'; why: string }
  | { type: 'quiet' } // a tick read it and nothing was unusual
  | { type: 'fired' } // a tick read it and its rule fired
  | { type: 'missed'; why: string } // a tick could not read it
  | { type: 'mute'; by: string; why: string }
  | { type: 'noise'; why: string } // triage called its hit noise
  | { type: 'unmute' }
  | { type: 'retire' }; // the watch is over

const TICKS = {
  quiet: { target: 'quiet', actions: 'read' },
  fired: { target: 'firing', actions: 'read' },
  missed: { actions: 'missed' },
  mute: { target: 'disabled', actions: 'mute' },
  noise: { target: 'disabled', actions: 'noise' },
  retire: { target: 'disabled', actions: 'retire' },
} as const;

export const monitorMachine = setup({
  types: { context: {} as MonitorContext, events: {} as MonitorEvent },
  guards: {
    canUnmute: ({ context }) => context.disabled === 'muted' || context.disabled === 'noise',
  },
  actions: {
    read: assign({ missed: 0 }),
    missed: assign(({ context, event }) =>
      event.type === 'missed' ? { missed: context.missed + 1, why: event.why.slice(0, 500) } : {},
    ),
    invalid: assign(({ event }) =>
      event.type === 'invalid' ? { disabled: 'invalid' as const, why: event.why.slice(0, 500) } : {},
    ),
    mute: assign(({ event }) =>
      event.type === 'mute'
        ? { disabled: 'muted' as const, why: `muted by ${event.by}${event.why ? `: ${event.why}` : ''}` }
        : {},
    ),
    noise: assign(({ event }) =>
      event.type === 'noise' ? { disabled: 'noise' as const, why: event.why.slice(0, 500) } : {},
    ),
    retire: assign({ disabled: 'watch_over' as const, why: '' }),
    clear: assign({ disabled: '' as const, why: '', missed: 0 }),
  },
}).createMachine({
  id: 'monitor',
  initial: 'proposed',
  context: { disabled: '', why: '', missed: 0 },
  states: {
    proposed: { on: { validate: { target: 'validating' }, retire: TICKS.retire } },
    validating: {
      on: { valid: { target: 'armed' }, invalid: { target: 'disabled', actions: 'invalid' }, retire: TICKS.retire },
    },
    armed: { on: TICKS },
    quiet: { on: TICKS },
    firing: { on: TICKS },
    disabled: {
      on: {
        unmute: { guard: 'canUnmute', target: 'armed', actions: 'clear' },
        retire: { target: 'disabled', actions: 'retire' },
      },
    },
  },
});

export type MonitorSnapshot = SnapshotFrom<typeof monitorMachine>;

export function freshMonitor(): MonitorSnapshot {
  return initialTransition(monitorMachine)[0];
}

export function restoreMonitor(state: MonitorState, context: MonitorContext): MonitorSnapshot {
  return monitorMachine.resolveState({ value: state, context });
}

export function monitorState(snapshot: MonitorSnapshot): MonitorState {
  return snapshot.value;
}

// The next snapshot; an event its state does not take is a bug, so it throws.
export function moveMonitor(snapshot: MonitorSnapshot, event: MonitorEvent): MonitorSnapshot {
  if (!snapshot.can(event)) throw new Error(`a monitor ${monitorState(snapshot)} cannot take ${event.type}`);
  return transition(monitorMachine, snapshot, event)[0];
}

// Whether ticks read it.
export function monitorLive(state: MonitorState): boolean {
  return state === 'armed' || state === 'quiet' || state === 'firing';
}
