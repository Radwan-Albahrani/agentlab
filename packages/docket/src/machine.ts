// The card pipeline as a machine: which stage a run may go to from which, on what fact. Pure: the agent's jobs do the
// side effects (chats, pull requests, merges) and send it what happened; a move it does not allow throws.
import { assign, initialTransition, setup, transition, type SnapshotFrom } from 'xstate';
import { canMove, CHAT_STAGES, HALT_CHECKS, HALT_TRIES, type Ask, type Halt, type Stage } from './model.ts';

export interface PipelineSettings {
  plans: 'always' | 'risky' | 'never'; // when the owner OKs a plan
  merge: 'ask' | 'low_risk' | 'never'; // low_risk: an approved, green, low-risk PR merges alone
  rounds: number; // fix rounds before the run asks the owner
}

export interface PipelineContext {
  settings: PipelineSettings;
  attempt: number;
  rounds: number; // fix rounds used in this attempt
  blockedFrom: Stage | null;
  verdict: '' | 'approve' | 'changes';
  risky: boolean; // the plan touches something risky (or says high risk)
  halts: number; // stops sent to T3 (or that T3 refused) since it stopped or failed
  checks: number; // reads of T3 since the last stop was sent
  haltWhy: string; // what the last halt step saw: T3's refusal, its chats' runs still going, or settled
}

export type PipelineEvent =
  | { type: 'begin' } // the planning chat started
  | { type: 'planned'; risky: boolean }
  | { type: 'plan_answer'; yes: boolean; change: boolean } // change: the owner asked for another plan
  | { type: 'question' } // the chat asks the owner something only they can answer
  | { type: 'answered' }
  | { type: 'pr_opened' }
  | { type: 'review_started' }
  | { type: 'reviewed'; verdict: 'approve' | 'changes' }
  | { type: 'fixed' }
  | { type: 'merge_answer'; yes: boolean }
  | { type: 'auto_merge'; lowRisk: boolean } // merge setting low_risk: the agent checked CI, risk and files
  | { type: 'merged' } // by the run, or by someone on GitHub
  | { type: 'merge_failed' } // no right to merge: the owner merges on GitHub, the run follows
  | { type: 'stop' }
  | { type: 'fail' }
  // a stopped or failed run's chats, each a fact the agent read from T3 or got from its stop call (why: what it saw)
  | { type: 'interrupt_sent'; why: string } // T3 took the stop for every chat that was running
  | { type: 'interrupt_failed'; why: string } // T3 refused it, or did not answer
  | { type: 'chats_settled'; why: string } // T3's database shows none of its chats' runs going
  | { type: 'still_running'; why: string } // T3's database still shows one going
  | { type: 'requeue' }
  | { type: 'stalled' } // the chat showed no activity for STALL_S (the stall job read it from T3)
  | { type: 'nudged' }; // the owner's Nudge reached the chat

const STOPPABLE = { stop: { target: 'stopping' }, fail: { target: 'failed' } } as const;
const REQUEUE = { requeue: { target: 'queued', actions: 'nextAttempt' } } as const;

// A chat stage's own states: active while its chat shows activity, stuck once it showed none for STALL_S, until the
// owner nudges it (or stops the run). A fact the chat hands over meanwhile moves the run on as ever.
const WATCHED = {
  initial: 'active',
  states: {
    active: { on: { stalled: { target: 'stuck' } } },
    stuck: { on: { nudged: { target: 'active' } } },
  },
} as const;

// stopping and failed: the run is over, and its chats halt. requesting: a stop must be sent; confirming: it was, and
// T3 is read until its chats' runs show settled (`settled`: halted for a failed run, stopped for a stopping one);
// HALT_CHECKS reads that still see one going send another stop, and HALT_TRIES stops (sent or refused) that did not
// settle them leave it stuck.
function halting<T extends string>(settled: T) {
  return {
    requesting: {
      on: {
        chats_settled: { target: settled, actions: 'rememberHaltWhy' },
        interrupt_sent: { target: 'confirming', actions: ['countHalt', 'rememberHaltWhy'] },
        interrupt_failed: [
          { guard: 'haltTriesLeft', actions: ['countHalt', 'rememberHaltWhy'] },
          { target: 'stuck', actions: ['countHalt', 'rememberHaltWhy'] },
        ],
      },
    },
    confirming: {
      on: {
        chats_settled: { target: settled, actions: 'rememberHaltWhy' },
        still_running: [
          { guard: 'haltChecksLeft', actions: ['countCheck', 'rememberHaltWhy'] },
          { guard: 'haltTriesSent', target: 'stuck', actions: ['countCheck', 'rememberHaltWhy'] },
          { target: 'requesting', actions: ['countCheck', 'rememberHaltWhy'] },
        ],
      },
    },
    stuck: {},
  } as const;
}

// asked to stop: stopped only once a read of T3 saw its chats settled
const STOPPING = { initial: 'requesting', states: halting('#pipeline.stopped'), on: REQUEUE } as const;
// failed (a fact already): its chats halt within it
const FAILING = {
  initial: 'requesting',
  states: { ...halting('halted'), halted: {} },
  on: REQUEUE,
} as const;

export const pipeline = setup({
  types: {
    context: {} as PipelineContext,
    events: {} as PipelineEvent,
    input: {} as { settings: PipelineSettings; attempt?: number },
  },
  guards: {
    planNeedsOk: ({ context, event }) =>
      event.type === 'planned' &&
      (context.settings.plans === 'always' || (context.settings.plans === 'risky' && event.risky)),
    planApproved: ({ event }) => event.type === 'plan_answer' && event.yes && !event.change,
    planChange: ({ event }) => event.type === 'plan_answer' && event.change,
    approved: ({ event }) => event.type === 'reviewed' && event.verdict === 'approve',
    roundsLeft: ({ context }) => context.rounds < context.settings.rounds,
    mayAutoMerge: ({ context, event }) =>
      event.type === 'auto_merge' && context.settings.merge === 'low_risk' && event.lowRisk && !context.risky,
    mergeYes: ({ event }) => event.type === 'merge_answer' && event.yes,
    fromReview: ({ context }) => context.blockedFrom === 'reviewing',
    fromPlanning: ({ context }) => context.blockedFrom === 'planning',
    fromFixing: ({ context }) => context.blockedFrom === 'fixing',
    haltTriesLeft: ({ context }) => context.halts + 1 < HALT_TRIES,
    haltTriesSent: ({ context }) => context.halts >= HALT_TRIES,
    haltChecksLeft: ({ context }) => context.checks + 1 < HALT_CHECKS,
  },
  actions: {
    blockFrom: assign({ blockedFrom: (_, params: { from: Stage }) => params.from }),
    rememberRisk: assign({ risky: ({ event }) => event.type === 'planned' && event.risky }),
    rememberVerdict: assign({ verdict: ({ event }) => (event.type === 'reviewed' ? event.verdict : '') }),
    countRound: assign({ rounds: ({ context }) => context.rounds + 1 }),
    resetRounds: assign({ rounds: 0 }),
    countHalt: assign({ halts: ({ context }) => context.halts + 1, checks: 0 }),
    countCheck: assign({ checks: ({ context }) => context.checks + 1 }),
    rememberHaltWhy: assign({ haltWhy: ({ event }) => ('why' in event ? event.why.slice(0, 300) : '') }),
    nextAttempt: assign({
      attempt: ({ context }) => context.attempt + 1,
      rounds: 0,
      verdict: '',
      blockedFrom: null,
      halts: 0,
      checks: 0,
      haltWhy: '',
    }),
  },
}).createMachine({
  id: 'pipeline',
  initial: 'queued',
  context: ({ input }) => ({
    settings: input.settings,
    attempt: input.attempt ?? 1,
    rounds: 0,
    blockedFrom: null,
    verdict: '',
    risky: false,
    halts: 0,
    checks: 0,
    haltWhy: '',
  }),
  states: {
    queued: { on: { begin: { target: 'planning' }, ...STOPPABLE } },
    planning: {
      ...WATCHED,
      on: {
        planned: [
          { guard: 'planNeedsOk', target: 'plan_ok', actions: 'rememberRisk' },
          { target: 'working', actions: 'rememberRisk' },
        ],
        question: { target: 'blocked', actions: { type: 'blockFrom', params: { from: 'planning' } } },
        ...STOPPABLE,
      },
    },
    plan_ok: {
      on: {
        plan_answer: [
          { guard: 'planChange', target: 'planning' },
          { guard: 'planApproved', target: 'working' },
          { target: 'stopping' },
        ],
        ...STOPPABLE,
      },
    },
    working: {
      ...WATCHED,
      on: {
        pr_opened: { target: 'pr_open' },
        question: { target: 'blocked', actions: { type: 'blockFrom', params: { from: 'working' } } },
        ...STOPPABLE,
      },
    },
    pr_open: { on: { review_started: { target: 'reviewing' }, ...STOPPABLE } },
    reviewing: {
      ...WATCHED,
      on: {
        reviewed: [
          { guard: 'approved', target: 'merge_ok', actions: 'rememberVerdict' },
          { guard: 'roundsLeft', target: 'fixing', actions: ['rememberVerdict', 'countRound'] },
          { target: 'blocked', actions: ['rememberVerdict', { type: 'blockFrom', params: { from: 'reviewing' } }] },
        ],
        question: { target: 'blocked', actions: { type: 'blockFrom', params: { from: 'reviewing' } } },
        ...STOPPABLE,
      },
    },
    fixing: {
      ...WATCHED,
      on: {
        fixed: { target: 'reviewing' },
        question: { target: 'blocked', actions: { type: 'blockFrom', params: { from: 'fixing' } } },
        ...STOPPABLE,
      },
    },
    merge_ok: {
      on: {
        merge_answer: [{ guard: 'mergeYes', target: 'merging' }, {}], // a no leaves it open: the owner may merge on GitHub
        auto_merge: { guard: 'mayAutoMerge', target: 'merging' },
        merged: { target: 'merged' },
        ...STOPPABLE,
      },
    },
    merging: { on: { merged: { target: 'merged' }, merge_failed: { target: 'merge_ok' }, fail: { target: 'failed' } } },
    merged: { type: 'final' },
    blocked: {
      on: {
        // the owner's answer goes back to where the question came from; after the fix rounds ran out, to a new fix
        answered: [
          { guard: 'fromReview', target: 'fixing', actions: 'resetRounds' },
          { guard: 'fromPlanning', target: 'planning' },
          { guard: 'fromFixing', target: 'fixing' },
          { target: 'working' },
        ],
        ...STOPPABLE,
      },
    },
    stopping: STOPPING,
    stopped: { on: REQUEUE },
    failed: FAILING,
  },
});

export type PipelineSnapshot = SnapshotFrom<typeof pipeline>;

// What a run keeps of its machine (in the agent's runs.db), and the snapshot it comes back as. halt: a stopping,
// stopped or failed run's; one saved before halts existed comes back halted (stopped), as its stop or failure had
// already run its course, and one saved halting (before requesting and confirming) comes back requesting, so a stop is
// sent and confirmed. One saved stopped before stopping, its chats not halted yet, comes back stopping. stuck: a chat
// stage's chat went quiet (none: active).
export interface SavedRun {
  stage: Stage;
  halt?: Halt | 'halting';
  stuck?: true;
  context: Omit<PipelineContext, 'halts' | 'checks' | 'haltWhy'> & Partial<PipelineContext>;
}

export function begin(settings: PipelineSettings, attempt = 1): PipelineSnapshot {
  return initialTransition(pipeline, { settings, attempt })[0];
}

// The next snapshot; an event the run's stage does not take is a bug, so it throws.
export function move(snapshot: PipelineSnapshot, event: PipelineEvent): PipelineSnapshot {
  if (!snapshot.can(event)) throw new Error(`a run in ${stageOf(snapshot)} cannot take ${event.type}`);
  return transition(pipeline, snapshot, event)[0];
}

export function save(snapshot: PipelineSnapshot): SavedRun {
  const halt = haltOf(snapshot);
  const stuck = stuckOf(snapshot) ? { stuck: true as const } : {};
  return { stage: stageOf(snapshot), ...(halt ? { halt } : {}), ...stuck, context: snapshot.context };
}

export function restore(saved: SavedRun): PipelineSnapshot {
  const context = { halts: 0, checks: 0, haltWhy: '', ...saved.context };
  const halt = saved.halt === 'halting' ? 'requesting' : saved.halt;
  let value: string | Record<string, string> = saved.stage;
  if (saved.stuck && CHAT_STAGES.includes(saved.stage)) value = { [saved.stage]: 'stuck' };
  else if (saved.stage === 'failed') value = { failed: halt ?? 'halted' };
  else if (saved.stage === 'stopping') value = halt === 'halted' ? 'stopped' : { stopping: halt ?? 'requesting' };
  else if (saved.stage === 'stopped') value = halt === undefined || halt === 'halted' ? 'stopped' : { stopping: halt };
  return pipeline.resolveState({ value, context });
}

export function stageOf(snapshot: PipelineSnapshot): Stage {
  const value = snapshot.value;
  return typeof value === 'string' ? value : (Object.keys(value)[0] as Stage);
}

// Where a stopping, stopped or failed run's chats stand; null for a run in any other stage.
export function haltOf(snapshot: PipelineSnapshot): Halt | null {
  const value = snapshot.value;
  if (value === 'stopped') return 'halted';
  if (typeof value === 'string') return null;
  if ('stopping' in value) return value.stopping;
  if ('failed' in value) return value.failed;
  return null;
}

// Whether a run in a chat stage is stuck there: its chat showed no activity for STALL_S.
export function stuckOf(snapshot: PipelineSnapshot): boolean {
  const value = snapshot.value;
  if (typeof value === 'string') return false;
  return CHAT_STAGES.includes(stageOf(snapshot)) && Object.values(value)[0] === 'stuck';
}

// What the run waits on its owner for in this snapshot, if anything.
export function askOf(snapshot: PipelineSnapshot, mergeAnswered = false): Ask | null {
  const stage = stageOf(snapshot);
  if (stuckOf(snapshot)) return 'stalled';
  if (stage === 'plan_ok') return 'plan';
  if (stage === 'blocked') return 'question';
  if (stage === 'merge_ok' && snapshot.context.settings.merge === 'ask' && !mergeAnswered) return 'merge';
  return null;
}

// Every move the machine can make, as [from, to], also from within a stage's own states (to #pipeline.<stage>): each
// must be one STAGES allows (the tests check).
export function moves(): [Stage, Stage][] {
  const out: [Stage, Stage][] = [];
  const targets = (on: object | undefined): string[] =>
    Object.values(on ?? {})
      .flatMap((t: unknown): unknown[] => (Array.isArray(t) ? (t as unknown[]) : [t]))
      .map((one) => (one as { target?: string }).target ?? '')
      .filter(Boolean);
  for (const [from, node] of Object.entries(pipeline.config.states ?? {})) {
    for (const target of targets(node.on)) out.push([from as Stage, target as Stage]);
    for (const inner of Object.values(node.states ?? {})) {
      for (const target of targets(inner.on)) {
        if (target.startsWith('#pipeline.')) out.push([from as Stage, target.slice('#pipeline.'.length) as Stage]);
      }
    }
  }
  return out;
}

// Whether every move the machine can make is one STAGES allows.
export function agreesWithStages(): boolean {
  return moves().every(([from, to]) => canMove(from, to));
}
