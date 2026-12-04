// One dependency run as a machine: what it found is checked here (install and typecheck, capped), pushed as a deps/*
// branch and decided by CI. When the whole set fails, each upgrade is tried alone on top of what passed (a capped number
// of CI runs; the rest wait for the next run). Pure: the job does the work and sends it what happened; the run is saved
// after every move, so a restart carries on waiting for CI instead of starting over.
import { assign, initialTransition, setup, transition, type SnapshotFrom } from 'xstate';
import type { Candidate } from './upgrade.ts';

export const MAX_ALONE = 4; // CI runs for upgrades tried alone, per run; the rest are tried at the next run
export const MAX_PUSHES = 3; // tries to push a branch before the run gives up
export const PUSH_RETRY_MS = 15 * 60_000;

export interface Hold {
  candidate: Candidate;
  check: string; // install, typecheck, download, ci
  log: string;
  url: string; // the CI run that failed it, when CI did
}

export interface RunContext {
  release: string; // the release folder it started from
  base: string; // that release's commit: every branch is made on it
  found: Candidate[];
  phase: 'together' | 'alone';
  trying: Candidate[]; // the set under check now (alone: what passed plus `alone`)
  alone: Candidate | null;
  queue: Candidate[]; // still to try alone
  passed: Candidate[]; // the set CI passed last
  tries: number; // upgrades tried alone so far
  branch: string;
  sha: string;
  pushedAt: number; // epoch ms
  pushes: number; // failed pushes in a row
  retryAt: number; // epoch ms: the next push
  held: Hold[];
  deferred: Candidate[]; // left for the next run (the cap on tries alone)
  error: string; // why a run ended as failed or ci_timeout
}

export type RunEvent =
  | { type: 'found'; candidates: Candidate[] }
  | { type: 'local_ok' }
  | { type: 'local_failed'; check: string; log: string }
  | { type: 'pushed'; branch: string; sha: string; at: number }
  | { type: 'push_failed'; reason: string; retryable: boolean; at: number }
  | { type: 'retry_push' }
  | { type: 'ci_passed'; url: string }
  | { type: 'ci_failed'; url: string; log: string }
  | { type: 'ci_timeout'; reason: string }
  | { type: 'accepted' };

export const STATES = [
  'finding',
  'checking',
  'pushing',
  'push_failed',
  'awaiting_ci',
  'bisecting',
  'accepting',
  'done',
  'failed',
  'ci_timeout',
] as const;
export type RunState = (typeof STATES)[number];
export const FINAL: readonly RunState[] = ['done', 'failed', 'ci_timeout'];

const failure = (event: RunEvent): Omit<Hold, 'candidate'> => {
  if (event.type === 'local_failed') return { check: event.check, log: event.log, url: '' };
  if (event.type === 'ci_failed') return { check: 'ci', log: event.log, url: event.url };
  throw new Error(`${event.type} is no failure`);
};

export const runMachine = setup({
  types: {
    context: {} as RunContext,
    events: {} as RunEvent,
    input: {} as { release: string; base: string },
  },
  guards: {
    nothingFound: ({ event }) => event.type === 'found' && event.candidates.length === 0,
    togetherOfMany: ({ context }) => context.phase === 'together' && context.trying.length > 1,
    together: ({ context }) => context.phase === 'together',
    mayRetryPush: ({ context, event }) =>
      event.type === 'push_failed' && event.retryable && context.pushes + 1 < MAX_PUSHES,
    moreToTry: ({ context }) => context.queue.length > 0 && context.tries < MAX_ALONE,
    anyPassed: ({ context }) => context.passed.length > 0,
  },
  actions: {
    tryAll: assign(({ event }) => {
      const found = event.type === 'found' ? event.candidates : [];
      return { found, trying: found, phase: 'together' as const };
    }),
    startBisect: assign(({ context }) => ({
      phase: 'alone' as const,
      queue: context.found,
      passed: [],
      trying: [],
      alone: null,
    })),
    holdTried: assign(({ context, event }) => {
      const candidate = context.phase === 'alone' ? context.alone : context.trying[0];
      if (!candidate) throw new Error('nothing was being tried');
      return { held: [...context.held, { candidate, ...failure(event) }] };
    }),
    nextAlone: assign(({ context }) => {
      const [next, ...rest] = context.queue;
      if (!next) throw new Error('nothing left to try');
      return { alone: next, trying: [...context.passed, next], queue: rest, tries: context.tries + 1 };
    }),
    deferRest: assign(({ context }) => ({ deferred: context.queue, queue: [] })),
    passTried: assign(({ context }) => ({ passed: context.trying })),
    pushedTo: assign(({ event }) =>
      event.type === 'pushed' ? { branch: event.branch, sha: event.sha, pushedAt: event.at, pushes: 0 } : {},
    ),
    pushLater: assign(({ context, event }) => ({
      pushes: context.pushes + 1,
      retryAt: event.type === 'push_failed' ? event.at + PUSH_RETRY_MS : 0,
    })),
    why: assign(({ event }) => {
      if (event.type === 'push_failed') return { error: `could not push the branch for CI: ${event.reason}` };
      if (event.type === 'ci_timeout') return { error: event.reason };
      return {};
    }),
    branchGone: assign({ branch: '', sha: '' }),
  },
}).createMachine({
  id: 'deps-run',
  initial: 'finding',
  context: ({ input }) => ({
    release: input.release,
    base: input.base,
    found: [],
    phase: 'together',
    trying: [],
    alone: null,
    queue: [],
    passed: [],
    tries: 0,
    branch: '',
    sha: '',
    pushedAt: 0,
    pushes: 0,
    retryAt: 0,
    held: [],
    deferred: [],
    error: '',
  }),
  states: {
    finding: {
      on: {
        found: [
          { guard: 'nothingFound', target: 'done' },
          { target: 'checking', actions: 'tryAll' },
        ],
      },
    },
    // a failed check or CI run: a set of many goes to the bisect, one upgrade alone is held
    checking: {
      on: {
        local_ok: { target: 'pushing' },
        local_failed: [
          { guard: 'togetherOfMany', target: 'bisecting', actions: 'startBisect' },
          { target: 'bisecting', actions: 'holdTried' },
        ],
      },
    },
    pushing: {
      on: {
        pushed: { target: 'awaiting_ci', actions: 'pushedTo' },
        push_failed: [
          { guard: 'mayRetryPush', target: 'push_failed', actions: 'pushLater' },
          { target: 'failed', actions: 'why' },
        ],
      },
    },
    push_failed: { on: { retry_push: { target: 'pushing' } } },
    awaiting_ci: {
      on: {
        ci_passed: [
          { guard: 'together', target: 'accepting', actions: ['passTried', 'branchGone'] },
          { target: 'bisecting', actions: ['passTried', 'branchGone'] },
        ],
        ci_failed: [
          { guard: 'togetherOfMany', target: 'bisecting', actions: ['startBisect', 'branchGone'] },
          { target: 'bisecting', actions: ['holdTried', 'branchGone'] },
        ],
        ci_timeout: { target: 'ci_timeout', actions: 'why' },
      },
    },
    // where to next, at once: the next upgrade alone, else take what passed
    bisecting: {
      always: [
        { guard: 'moreToTry', target: 'checking', actions: 'nextAlone' },
        { guard: 'anyPassed', target: 'accepting', actions: 'deferRest' },
        { target: 'done', actions: 'deferRest' },
      ],
    },
    accepting: { on: { accepted: { target: 'done' } } },
    done: { type: 'final' },
    failed: { type: 'final' },
    ci_timeout: { type: 'final' },
  },
});

export type RunSnapshot = SnapshotFrom<typeof runMachine>;

// What a run keeps on disk (run.json), and the snapshot it comes back as.
export interface SavedRun {
  state: RunState;
  context: RunContext;
}

export function begin(release: string, base: string): RunSnapshot {
  return initialTransition(runMachine, { release, base })[0];
}

export function stateOf(snapshot: RunSnapshot): RunState {
  const value = snapshot.value;
  if (typeof value !== 'string' || !(STATES as readonly string[]).includes(value)) {
    throw new Error(`a dependency run in no known state: ${JSON.stringify(value)}`);
  }
  return value;
}

// The next snapshot; an event the run's state does not take is a bug, so it throws.
export function move(snapshot: RunSnapshot, event: RunEvent): RunSnapshot {
  if (!snapshot.can(event)) throw new Error(`a dependency run in ${stateOf(snapshot)} cannot take ${event.type}`);
  return transition(runMachine, snapshot, event)[0];
}

export function save(snapshot: RunSnapshot): SavedRun {
  return { state: stateOf(snapshot), context: snapshot.context };
}

export function restore(saved: SavedRun): RunSnapshot {
  if (!(STATES as readonly string[]).includes(saved.state) || saved.state === 'bisecting') {
    throw new Error(`a saved dependency run in no state it can rest in: ${saved.state}`);
  }
  return runMachine.resolveState({ value: saved.state, context: saved.context });
}
