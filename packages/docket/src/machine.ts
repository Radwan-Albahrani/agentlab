// The card pipeline as a machine: which stage a run may go to from which, on what fact. Pure: the agent's jobs do the
// side effects (chats, pull requests, merges) and send it what happened; a move it does not allow throws.
import { assign, initialTransition, setup, transition, type SnapshotFrom } from 'xstate';
import { canMove, type Ask, type Stage } from './model.ts';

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
  | { type: 'requeue' };

const STOPPABLE = { stop: { target: 'stopped' }, fail: { target: 'failed' } } as const;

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
  },
  actions: {
    blockFrom: assign({ blockedFrom: (_, params: { from: Stage }) => params.from }),
    rememberRisk: assign({ risky: ({ event }) => event.type === 'planned' && event.risky }),
    rememberVerdict: assign({ verdict: ({ event }) => (event.type === 'reviewed' ? event.verdict : '') }),
    countRound: assign({ rounds: ({ context }) => context.rounds + 1 }),
    resetRounds: assign({ rounds: 0 }),
    nextAttempt: assign({ attempt: ({ context }) => context.attempt + 1, rounds: 0, verdict: '', blockedFrom: null }),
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
  }),
  states: {
    queued: { on: { begin: { target: 'planning' }, ...STOPPABLE } },
    planning: {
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
          { target: 'stopped' },
        ],
        ...STOPPABLE,
      },
    },
    working: {
      on: {
        pr_opened: { target: 'pr_open' },
        question: { target: 'blocked', actions: { type: 'blockFrom', params: { from: 'working' } } },
        ...STOPPABLE,
      },
    },
    pr_open: { on: { review_started: { target: 'reviewing' }, ...STOPPABLE } },
    reviewing: {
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
    stopped: { on: { requeue: { target: 'queued', actions: 'nextAttempt' } } },
    failed: { on: { requeue: { target: 'queued', actions: 'nextAttempt' } } },
  },
});

export type PipelineSnapshot = SnapshotFrom<typeof pipeline>;

// What a run keeps of its machine (in the agent's runs.db), and the snapshot it comes back as.
export interface SavedRun {
  stage: Stage;
  context: PipelineContext;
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
  return { stage: stageOf(snapshot), context: snapshot.context };
}

export function restore(saved: SavedRun): PipelineSnapshot {
  return pipeline.resolveState({ value: saved.stage, context: saved.context });
}

export function stageOf(snapshot: PipelineSnapshot): Stage {
  return snapshot.value;
}

// What the run waits on its owner for in this snapshot, if anything.
export function askOf(snapshot: PipelineSnapshot, mergeAnswered = false): Ask | null {
  const stage = stageOf(snapshot);
  if (stage === 'plan_ok') return 'plan';
  if (stage === 'blocked') return 'question';
  if (stage === 'merge_ok' && snapshot.context.settings.merge === 'ask' && !mergeAnswered) return 'merge';
  return null;
}

// Every move the machine can make, as [from, to]: each must be one STAGES allows (the tests check).
export function moves(): [Stage, Stage][] {
  const out: [Stage, Stage][] = [];
  for (const [from, node] of Object.entries(pipeline.config.states ?? {})) {
    for (const t of Object.values(node.on ?? {})) {
      for (const one of Array.isArray(t) ? t : [t]) {
        const target = (one as { target?: string }).target;
        if (target) out.push([from as Stage, target as Stage]);
      }
    }
  }
  return out;
}

// Whether every move the machine can make is one STAGES allows.
export function agreesWithStages(): boolean {
  return moves().every(([from, to]) => canMove(from, to));
}
