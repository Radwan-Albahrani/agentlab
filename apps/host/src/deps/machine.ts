// One dependency run as a machine. Every branch sits on the same base: origin/main as the run found it, plus the
// accepted overlay (one commit). The upgrades are checked here (install and typecheck), pushed together and decided by
// CI, which runs only the jobs the change can affect. A red run is attributed before anything is held: the failing jobs
// run again, by kind (a job's shards are one), on the candidate (`-rerun`) and on the base's tree alone (`-control`,
// committed on the rerun), side by side; only a job red on the candidate both times and green on the base holds the
// upgrade back. Anything else is the base's or a flake: the set
// counts as passed and the job is recorded as a flake to fix. A held set of many is bisected: each upgrade alone on top
// of what passed (a capped number; the rest wait for the next run). The run has a deadline: past it, what passed is
// taken and the rest waits. Pure: the job does the work and sends it what happened; the run is saved after every move,
// so a restart carries on where it was.
import { assign, initialTransition, setup, transition, type SnapshotFrom } from 'xstate';
import type { Candidate } from './upgrade.ts';

export const MAX_ALONE = 4; // upgrades tried alone per run; the rest are tried at the next run
export const MAX_PUSHES = 3; // tries to push before the run gives up
export const PUSH_RETRY_MS = 15 * 60_000;
export const RUN_MAX_MS = 8 * 3600_000; // a run's whole time: past it, what passed is taken and the rest deferred

// One job of a CI run: green, red, or not run (skipped as unaffected).
export interface JobResult {
  name: string;
  ok: boolean | null;
  url: string;
}

export interface Hold {
  candidate: Candidate;
  check: string; // install, typecheck, download, ci
  log: string;
  url: string; // the CI run that failed it, when CI did
}

// A CI job that failed without the upgrade being its cause: green when run again (flaky), or red on the base too
// (main's own failure). Recorded with its job's link, as a bug to fix.
export interface Flake {
  job: string;
  url: string;
  kind: 'flaky' | 'main';
  log: string;
}

export interface Failure {
  url: string;
  log: string;
  jobs: JobResult[];
}

// What the reruns said: the jobs that hold the upgrade back (red on it twice, green on the base), with why, and the
// failures that were not its.
export interface Verdict {
  upgrade: string[];
  url: string;
  log: string;
  flakes: Flake[];
  baseRed: string[]; // jobs red on the base: any later red of theirs is the base's too
}

interface Ref {
  branch: string;
  sha: string;
}

export interface RunContext {
  startedAt: number; // epoch ms
  main: string; // origin/main when the run started
  base: string; // main with the accepted overlay, as a commit (main itself when the overlay changes nothing)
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
  failure: Failure | null; // the set's red CI run, while its reruns decide whose it is
  rerun: Ref | null;
  control: Ref | null;
  held: Hold[];
  deferred: Candidate[]; // left for the next run
  flakes: Flake[];
  baseRed: string[];
  notes: string[]; // why something was deferred
  error: string; // why a run ended as failed
}

export type RunEvent =
  | { type: 'found'; main: string; base: string; candidates: Candidate[] }
  | { type: 'unreachable'; reason: string }
  | { type: 'local_ok' }
  | { type: 'local_failed'; check: string; log: string }
  | { type: 'pushed'; branch: string; sha: string; at: number }
  | { type: 'reruns_pushed'; rerun: Ref; control: Ref; at: number }
  | { type: 'push_failed'; reason: string; retryable: boolean; at: number }
  | { type: 'retry_push' }
  | { type: 'ci_passed'; url: string }
  | { type: 'ci_failed'; failure: Failure }
  | { type: 'judged'; verdict: Verdict }
  | { type: 'ci_timeout'; reason: string }
  | { type: 'deadline'; reason: string }
  | { type: 'accepted' };

export const STATES = [
  'finding',
  'checking',
  'pushing',
  'push_failed',
  'awaiting_ci',
  'attributing',
  'rerun_push_failed',
  'awaiting_reruns',
  'bisecting',
  'accepting',
  'done',
  'failed',
] as const;
export type RunState = (typeof STATES)[number];
export const FINAL: readonly RunState[] = ['done', 'failed'];
// where a run waits on GitHub or a clock: the deadline is checked there
export const WAITING: readonly RunState[] = ['push_failed', 'awaiting_ci', 'rerun_push_failed', 'awaiting_reruns'];

export const setKey = (set: readonly Candidate[]): string => set.map((c) => `${c.kind}:${c.name}@${c.to}`).join(',');

export const redJobs = (jobs: readonly JobResult[]): string[] => jobs.filter((j) => j.ok === false).map((j) => j.name);

// The upgrade a failure holds back: the one tried alone, or the only one tried together.
const tried = (c: RunContext): Candidate => {
  const candidate = c.phase === 'alone' ? c.alone : c.trying[0];
  if (!candidate) throw new Error('nothing was being tried');
  return candidate;
};

// The set's candidates CI has not passed: deferred to the next run.
const undecided = (c: RunContext): Candidate[] => {
  const passed = new Set(c.passed.map((p) => setKey([p])));
  return [...c.trying, ...c.queue].filter((t) => !passed.has(setKey([t])));
};

const addFlakes = (known: readonly Flake[], more: readonly Flake[]): Flake[] => [
  ...known,
  ...more.filter((f) => !known.some((k) => k.job === f.job)),
];

export const runMachine = setup({
  types: {
    context: {} as RunContext,
    events: {} as RunEvent,
    input: {} as { at: number },
  },
  guards: {
    nothingFound: ({ event }) => event.type === 'found' && event.candidates.length === 0,
    togetherOfMany: ({ context }) => context.phase === 'together' && context.trying.length > 1,
    together: ({ context }) => context.phase === 'together',
    mayRetryPush: ({ context, event }) =>
      event.type === 'push_failed' && event.retryable && context.pushes + 1 < MAX_PUSHES,
    moreToTry: ({ context }) => context.queue.length > 0 && context.tries < MAX_ALONE,
    anyPassed: ({ context }) => context.passed.length > 0,
    // every red job was already red on the base this run: the base's, nothing to rerun
    baseRedOnly: ({ context, event }) => {
      if (event.type !== 'ci_failed') return false;
      const red = redJobs(event.failure.jobs);
      return red.length > 0 && red.every((j) => context.baseRed.includes(j));
    },
    upgradeAtFault: ({ event }) => event.type === 'judged' && event.verdict.upgrade.length > 0,
    upgradeAtFaultOfMany: ({ context, event }) =>
      event.type === 'judged' &&
      event.verdict.upgrade.length > 0 &&
      context.phase === 'together' &&
      context.trying.length > 1,
  },
  actions: {
    based: assign(({ event }) => (event.type === 'found' ? { main: event.main, base: event.base } : {})),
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
    holdLocal: assign(({ context, event }) =>
      event.type === 'local_failed'
        ? { held: [...context.held, { candidate: tried(context), check: event.check, log: event.log, url: '' }] }
        : {},
    ),
    holdJudged: assign(({ context, event }) =>
      event.type === 'judged'
        ? {
            held: [
              ...context.held,
              { candidate: tried(context), check: 'ci', log: event.verdict.log, url: event.verdict.url },
            ],
          }
        : {},
    ),
    keepFailure: assign(({ event }) => (event.type === 'ci_failed' ? { failure: event.failure } : {})),
    failureGone: assign({ failure: null, rerun: null, control: null }),
    baseFlakes: assign(({ context, event }) => {
      if (event.type !== 'ci_failed') return {};
      const more = event.failure.jobs
        .filter((j) => j.ok === false)
        .map((j) => ({ job: j.name, url: j.url, kind: 'main' as const, log: event.failure.log }));
      return { flakes: addFlakes(context.flakes, more) };
    }),
    judgedFlakes: assign(({ context, event }) =>
      event.type === 'judged'
        ? {
            flakes: addFlakes(context.flakes, event.verdict.flakes),
            baseRed: [...new Set([...context.baseRed, ...event.verdict.baseRed])],
          }
        : {},
    ),
    nextAlone: assign(({ context }) => {
      const [next, ...rest] = context.queue;
      if (!next) throw new Error('nothing left to try');
      return { alone: next, trying: [...context.passed, next], queue: rest, tries: context.tries + 1 };
    }),
    deferRest: assign(({ context }) => ({ deferred: [...context.deferred, ...context.queue], queue: [] })),
    // CI never decided the set under check: the upgrade alone (or the whole set, together) waits for the next run
    deferTried: assign(({ context, event }) => {
      const notes = event.type === 'ci_timeout' ? [...context.notes, event.reason] : context.notes;
      if (context.phase === 'alone') return { deferred: [...context.deferred, tried(context)], notes };
      return { deferred: [...context.deferred, ...context.trying], trying: [], notes };
    }),
    deferAll: assign(({ context, event }) => ({
      deferred: [...context.deferred, ...undecided(context)],
      queue: [],
      trying: context.passed,
      notes: event.type === 'deadline' ? [...context.notes, event.reason] : context.notes,
    })),
    passTried: assign(({ context }) => ({ passed: context.trying })),
    pushedTo: assign(({ event }) =>
      event.type === 'pushed' ? { branch: event.branch, sha: event.sha, pushedAt: event.at, pushes: 0 } : {},
    ),
    rerunsTo: assign(({ event }) =>
      event.type === 'reruns_pushed'
        ? { rerun: event.rerun, control: event.control, pushedAt: event.at, pushes: 0 }
        : {},
    ),
    pushLater: assign(({ context, event }) => ({
      pushes: context.pushes + 1,
      retryAt: event.type === 'push_failed' ? event.at + PUSH_RETRY_MS : 0,
    })),
    why: assign(({ event }) => {
      if (event.type === 'push_failed') return { error: `could not push the branch for CI: ${event.reason}` };
      if (event.type === 'unreachable') return { error: `could not start from main: ${event.reason}` };
      return {};
    }),
  },
}).createMachine({
  id: 'deps-run',
  initial: 'finding',
  context: ({ input }) => ({
    startedAt: input.at,
    main: '',
    base: '',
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
    failure: null,
    rerun: null,
    control: null,
    held: [],
    deferred: [],
    flakes: [],
    baseRed: [],
    notes: [],
    error: '',
  }),
  states: {
    finding: {
      on: {
        found: [
          { guard: 'nothingFound', target: 'done', actions: 'based' },
          { target: 'checking', actions: ['based', 'tryAll'] },
        ],
        unreachable: { target: 'failed', actions: 'why' },
      },
    },
    // a failed check here: a set of many goes to the bisect, one upgrade alone is held
    checking: {
      on: {
        local_ok: { target: 'pushing' },
        local_failed: [
          { guard: 'togetherOfMany', target: 'bisecting', actions: 'startBisect' },
          { target: 'bisecting', actions: 'holdLocal' },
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
    push_failed: {
      on: {
        retry_push: { target: 'pushing' },
        deadline: { target: 'bisecting', actions: 'deferAll' },
      },
    },
    awaiting_ci: {
      on: {
        ci_passed: [
          { guard: 'together', target: 'accepting', actions: 'passTried' },
          { target: 'bisecting', actions: 'passTried' },
        ],
        ci_failed: [
          { guard: 'baseRedOnly', target: 'bisecting', actions: ['baseFlakes', 'passTried'] },
          { target: 'attributing', actions: 'keepFailure' },
        ],
        ci_timeout: { target: 'bisecting', actions: 'deferTried' },
        deadline: { target: 'bisecting', actions: 'deferAll' },
      },
    },
    // the red jobs pushed again on the candidate and on the base alone, side by side
    attributing: {
      on: {
        reruns_pushed: { target: 'awaiting_reruns', actions: 'rerunsTo' },
        push_failed: [
          { guard: 'mayRetryPush', target: 'rerun_push_failed', actions: 'pushLater' },
          { target: 'failed', actions: 'why' },
        ],
      },
    },
    rerun_push_failed: {
      on: {
        retry_push: { target: 'attributing' },
        deadline: { target: 'bisecting', actions: 'deferAll' },
      },
    },
    awaiting_reruns: {
      on: {
        judged: [
          {
            guard: 'upgradeAtFaultOfMany',
            target: 'bisecting',
            actions: ['judgedFlakes', 'startBisect', 'failureGone'],
          },
          { guard: 'upgradeAtFault', target: 'bisecting', actions: ['judgedFlakes', 'holdJudged', 'failureGone'] },
          { target: 'bisecting', actions: ['judgedFlakes', 'passTried', 'failureGone'] },
        ],
        ci_timeout: { target: 'bisecting', actions: ['deferTried', 'failureGone'] },
        deadline: { target: 'bisecting', actions: ['deferAll', 'failureGone'] },
      },
    },
    // where to next, at once: a set that passed together is taken, else the next upgrade alone, else what passed
    bisecting: {
      always: [
        { guard: 'together', target: 'accepting', actions: 'deferRest' },
        { guard: 'moreToTry', target: 'checking', actions: 'nextAlone' },
        { guard: 'anyPassed', target: 'accepting', actions: 'deferRest' },
        { target: 'done', actions: 'deferRest' },
      ],
    },
    accepting: {
      always: { guard: ({ context }) => context.passed.length === 0, target: 'done' },
      on: { accepted: { target: 'done' } },
    },
    done: { type: 'final' },
    failed: { type: 'final' },
  },
});

export type RunSnapshot = SnapshotFrom<typeof runMachine>;

// What a run keeps on disk (run.json), and the snapshot it comes back as.
export interface SavedRun {
  state: RunState;
  context: RunContext;
}

export function begin(at: number): RunSnapshot {
  return initialTransition(runMachine, { at })[0];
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
