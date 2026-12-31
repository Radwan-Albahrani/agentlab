// The card pipeline as a machine: which stage a run may go to from which, on what fact, and the effects each move owes
// (its `owe` actions). Pure: the agent's reconciler feeds it what it observed (T3's chats, the hand-over files, GitHub)
// and records the effects it owes in an outbox, in the same transaction as the new snapshot; a move it does not allow
// throws.
import { assign, initialTransition, setup, transition, type SnapshotFrom } from 'xstate';
import { z } from 'zod';
import {
  canMove,
  CHAT_STAGES,
  HALT_CHECKS,
  HALT_TRIES,
  HaltShown,
  HOLDS,
  Stage,
  type Ask,
  type Halt,
  type Hold,
} from '@agentlab/core/docket-model';
import { clipWords } from '@agentlab/core/text-rules';

// Loose: a saved run keeps the keys the dispatch it came with has (its repository).
export const PipelineSettings = z.looseObject({
  plans: z.enum(['always', 'risky', 'never']), // when the owner OKs a plan
  merge: z.enum(['ask', 'low_risk', 'never']), // low_risk: an approved, green, low-risk PR merges alone
  rounds: z.number(), // fix rounds before the run asks the owner
});
export type PipelineSettings = z.infer<typeof PipelineSettings>;

export const SEND_BACKS = 2; // a partial hand-over is sent back this often before the owner is asked
export const REMINDERS = 1; // a chat that ended without its hand-over is reminded this often before the owner is asked
export const CONTINUES = 5; // a turn T3's restarts cut (and T3 did not continue) is told to carry on this often

export const PipelineContext = z.looseObject({
  settings: PipelineSettings,
  attempt: z.number(),
  rounds: z.number(), // fix rounds used in this attempt (an answer after they ran out starts them again)
  reviews: z.number(), // reviews asked again in this attempt: each one's hand-over has an id of its own
  blockedFrom: Stage.nullable(),
  verdict: z.enum(['', 'approve', 'changes']),
  risky: z.boolean(), // the plan touches something risky (or says high risk)
  split: z.boolean(), // the plan splits into parts: the OK makes the later parts sub-issues
  halts: z.number(), // stops sent to T3 (or that T3 refused) since it stopped or failed
  checks: z.number(), // reads of T3 since the last stop was sent
  haltWhy: z.string(), // what the last halt step saw: T3's refusal, its chats' runs still going, or settled
  sendBacks: z.number(), // partial hand-overs sent back in this stage
  reminders: z.number(), // missing hand-overs reminded in this stage
  continues: z.number(), // restart-cut turns told to carry on in this stage
  hold: z.enum([...HOLDS, '']), // why a chat stage is stuck ('' : it is not)
  waiting: z.boolean(), // in merge_ok: its failing checks wait for a person, so no merge is asked
});
export type PipelineContext = z.infer<typeof PipelineContext>;

export type ResumeTo = 'plan' | 'work' | 'review' | 'finish';

// Whether a plan needs its owner's OK before the work starts.
export function needsOk(settings: PipelineSettings, risky: boolean): boolean {
  return settings.plans === 'always' || (settings.plans === 'risky' && risky);
}

export type PipelineEvent =
  | { type: 'begin' } // the planning chat is owed
  | { type: 'resumed'; to: ResumeTo } // a run resumed goes straight to where its last one got to
  | { type: 'planned'; risky: boolean; split?: boolean }
  | { type: 'plan_answer'; yes: boolean; change: boolean; text?: string } // change: the owner asked for another plan
  | { type: 'question' } // the chat asks the owner something only they can answer
  | { type: 'asked_stronger'; again?: boolean } // the chat asks for a stronger model (again: it has asked before)
  | { type: 'answered'; text?: string }
  | { type: 'told'; text: string; comment?: string } // its owner commented after the hand-over: the chat reads it
  | { type: 'steered' } // what its owner said after the hand-over changes the work: the run goes back to it
  | { type: 'went_on' } // the chat asked about handed its file over before its owner answered
  | { type: 'pr_opened' } // the work was handed over whole, with its PR
  | { type: 'finished' } // the work (or, after a merge, what was left) was handed over whole with no PR to open
  | { type: 'handed'; outcome: 'partial' | 'missing'; missing?: string[] } // not whole: sent back, then the owner asked
  | { type: 'review_started' }
  | { type: 'review_fallback' } // the companion refused, was late or was withdrawn: the agent's own review chat does it
  // open: findings the review leaves open, blocking or not; ciFailing: CI fails on the PR. Only an approval with neither
  // goes to the merge; the others go to a fix round (or to the owner once the rounds ran out)
  | { type: 'reviewed'; verdict: 'approve' | 'changes'; open?: number; ciFailing?: boolean }
  | { type: 'fixed' }
  | { type: 'waits' } // the CI fix round found nothing to fix: what still fails waits for a person
  | { type: 'wait_over' } // no check fails or runs any more
  | { type: 'checks_failed' } // while it waits, a check fails that did not before
  | { type: 'moved' } // an approved PR has commits its review did not see: it is reviewed again
  | { type: 'merge_answer'; yes: boolean }
  | { type: 'auto_merge'; lowRisk: boolean } // merge setting low_risk: the agent checked CI, risk and files
  | { type: 'merged'; open?: boolean } // by the run, or by someone on GitHub (open: "done when" is not all met)
  | { type: 'merge_failed' } // no right to merge, or CI not green: the owner merges on GitHub, the run follows
  | { type: 'stop' }
  | { type: 'fail' }
  // a stopped or failed run's chats, each a fact the agent read from T3 or got from its stop call (why: what it saw)
  | { type: 'interrupt_sent'; why: string } // T3 took the stop for every chat that was running
  | { type: 'interrupt_failed'; why: string } // T3 refused it, or did not answer
  | { type: 'chats_settled'; why: string } // T3's database shows none of its chats' runs going
  | { type: 'still_running'; why: string } // T3's database still shows one going
  | { type: 'requeue' }
  | { type: 'stalled'; why: Hold } // the run's chat needs its owner (see Hold)
  | { type: 'cut' } // T3's restart cut the chat's turn and T3 did not continue it within its grace
  | { type: 'released' } // the chat runs again without the run sending anything (its owner wrote in it)
  | { type: 'nudged' }; // the owner's Nudge

// What a move owes, done by the agent's effect outbox; each is idempotent under the key the agent gives it.
export const Effect = z.discriminatedUnion('effect', [
  z.object({ effect: z.literal('startPlan') }), // the plan-and-work chat, in its worktree
  z.object({ effect: z.literal('goAhead') }), // the work prompt into the plan's chat
  z.object({ effect: z.literal('planChange'), text: z.string() }),
  z.object({ effect: z.literal('stronger'), again: z.boolean() }), // the chat carries on, on the model it asked for
  z.object({ effect: z.literal('answer'), text: z.string() }), // the owner's answer into the chat that asked
  // the owner's comment after the hand-over, to its chat
  z.object({ effect: z.literal('steer'), text: z.string(), comment: z.string().optional() }),
  z.object({ effect: z.literal('endReview') }), // the review that goes on, the companion's or the agent's own chat
  z.object({ effect: z.literal('split') }), // the later parts of a split plan become sub-issues on Docket
  z.object({ effect: z.literal('prReady') }), // the draft PR out of draft
  z.object({ effect: z.literal('startReview') }), // to the companion, or the agent's own review chat (again after a fix)
  z.object({ effect: z.literal('findings') }), // the review's findings into the work chat
  z.object({ effect: z.literal('finish') }), // what "done when" still asks after the merge, into the work chat
  z.object({ effect: z.literal('sendBack'), missing: z.array(z.string()) }), // the plan steps a hand-over left out
  z.object({ effect: z.literal('remind') }), // the hand-over a chat ended without
  z.object({ effect: z.literal('carryOn') }), // a turn T3's restart cut and T3 did not continue
  z.object({ effect: z.literal('nudge') }), // the owner's Nudge: a "continue", or the held effect again
  z.object({ effect: z.literal('haltChats') }), // T3's stop for the run's chats that run
  z.object({ effect: z.literal('withdrawReview') }), // the companion's review hand-over, if one is open
  z.object({ effect: z.literal('merge') }),
]);
export type Effect = z.infer<typeof Effect>;
export type EffectName = Effect['effect'];

type Owed = (a: { context: PipelineContext; event: PipelineEvent }) => Effect | null;
const owe = (effect: Effect | Owed) => ({ type: 'owe' as const, params: effect });
// the go-ahead, and the split of a plan that has parts
const GO_AHEAD = [owe({ effect: 'goAhead' }), owe(({ context }) => (context.split ? { effect: 'split' } : null))];
const ANSWER = owe(({ event }) => ({ effect: 'answer', text: event.type === 'answered' ? (event.text ?? '') : '' }));
const TOLD = {
  told: {
    actions: owe(({ event }) =>
      event.type === 'told' ? { effect: 'steer', text: event.text, comment: event.comment } : null,
    ),
  },
};
// a change goes back to a fix, its rounds counted anew; it is reviewed like any other before it can merge
const STEERED = {
  ...TOLD,
  steered: { target: 'fixing', actions: ['resetRounds', owe({ effect: 'endReview' })] },
} as const;
const STOPPABLE = { stop: { target: 'stopping' }, fail: { target: 'failed' } } as const;
// a merge with "done when" still open goes on in the work chat before the run is over
const FINISH = owe({ effect: 'finish' });
// its PR was merged on GitHub before the run got there: a review still going is ended
const MERGED = {
  merged: [
    { guard: 'criteriaOpen', target: 'finishing', actions: [owe({ effect: 'endReview' }), FINISH] },
    { target: 'merged', actions: owe({ effect: 'endReview' }) },
  ],
} as const;
const MERGED_BY_RUN = [{ guard: 'criteriaOpen', target: 'finishing', actions: FINISH }, { target: 'merged' }] as const;
const REQUEUE = { requeue: { target: 'queued', actions: 'nextAttempt' } } as const;
const QUESTION = (from: Stage) => ({ target: 'blocked', actions: { type: 'blockFrom', params: { from } } }) as const;

// A chat stage's own states: active while its chat works, stuck while the chat needs its owner (hold says why) until
// they nudge it, or the chat runs again by itself (released). A fact the chat hands over moves the run on as ever.
// While active: a hand-over that is not whole is sent back (or reminded), then the owner is asked; a turn T3's
// restart cut is told to carry on, CONTINUES times at most.
function watched(stage: Stage) {
  return {
    initial: 'active',
    entry: 'freshTries',
    states: {
      active: {
        on: {
          stalled: { target: 'stuck', actions: 'rememberHold' },
          asked_stronger: {
            actions: owe(({ event }) => ({
              effect: 'stronger',
              again: event.type === 'asked_stronger' && event.again === true,
            })),
          },
          handed: [
            {
              guard: 'sendBackLeft',
              actions: [
                'countSendBack',
                owe(({ event }) => ({
                  effect: 'sendBack',
                  missing: event.type === 'handed' ? (event.missing ?? []) : [],
                })),
              ],
            },
            { guard: 'reminderLeft', actions: ['countReminder', owe({ effect: 'remind' })] },
            { target: `#pipeline.blocked`, actions: { type: 'blockFrom', params: { from: stage } } },
          ],
          cut: [
            { guard: 'continueLeft', actions: ['countContinue', owe({ effect: 'carryOn' })] },
            { target: 'stuck', actions: 'holdRestart' },
          ],
        },
      },
      stuck: {
        on: {
          nudged: { guard: 'nudgeable', target: 'active', actions: ['clearHold', owe({ effect: 'nudge' })] },
          released: { target: 'active', actions: 'clearHold' },
        },
      },
    },
  } as const;
}

// stopping and failed: the run is over, its chats halt and its companion review is withdrawn. requesting: a stop
// must be sent; confirming: it was, and T3 is read until its chats' runs show settled (`settled`: halted for a failed
// run, stopped for a stopping one); HALT_CHECKS reads that still see one going send another stop, and HALT_TRIES
// stops (sent or refused) that did not settle them leave it stuck.
function halting<T extends string>(settled: T) {
  return {
    requesting: {
      entry: owe({ effect: 'haltChats' }),
      on: {
        chats_settled: { target: settled, actions: 'rememberHaltWhy' },
        interrupt_sent: { target: 'confirming', actions: ['countHalt', 'rememberHaltWhy'] },
        interrupt_failed: [
          { guard: 'haltTriesLeft', actions: ['countHalt', 'rememberHaltWhy', owe({ effect: 'haltChats' })] },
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

const OVER = [owe({ effect: 'withdrawReview' })];
// asked to stop: stopped only once a read of T3 saw its chats settled
const STOPPING = { initial: 'requesting', entry: OVER, states: halting('#pipeline.stopped'), on: REQUEUE } as const;
// failed (a fact already): its chats halt within it
const FAILING = {
  initial: 'requesting',
  entry: OVER,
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
    planNeedsOk: ({ context, event }) => event.type === 'planned' && needsOk(context.settings, event.risky),
    planApproved: ({ event }) => event.type === 'plan_answer' && event.yes && !event.change,
    planChange: ({ event }) => event.type === 'plan_answer' && event.change,
    approved: ({ event }) =>
      event.type === 'reviewed' && event.verdict === 'approve' && !event.open && event.ciFailing !== true,
    roundsLeft: ({ context }) => context.rounds < context.settings.rounds,
    waiting: ({ context }) => context.waiting,
    waitingRoundsLeft: ({ context }) => context.waiting && context.rounds < context.settings.rounds,
    mayAutoMerge: ({ context, event }) =>
      event.type === 'auto_merge' && context.settings.merge === 'low_risk' && event.lowRisk && !context.risky,
    mergeYes: ({ event }) => event.type === 'merge_answer' && event.yes,
    fromReview: ({ context }) => context.blockedFrom === 'reviewing',
    fromPlanning: ({ context }) => context.blockedFrom === 'planning',
    fromFixing: ({ context }) => context.blockedFrom === 'fixing',
    split: ({ context }) => context.split,
    criteriaOpen: ({ event }) => event.type === 'merged' && event.open === true,
    fromFinishing: ({ context }) => context.blockedFrom === 'finishing',
    // a run asking something after its merge is merged already: the merge seen again is no news
    mergedOpen: ({ context, event }) =>
      context.blockedFrom !== 'finishing' && event.type === 'merged' && event.open === true,
    mergedAnew: ({ context }) => context.blockedFrom !== 'finishing',
    toFinish: ({ event }) => event.type === 'resumed' && event.to === 'finish',
    toPlan: ({ event }) => event.type === 'resumed' && event.to === 'plan',
    toWork: ({ event }) => event.type === 'resumed' && event.to === 'work',
    sendBackLeft: ({ context, event }) =>
      event.type === 'handed' && event.outcome === 'partial' && context.sendBacks < SEND_BACKS,
    reminderLeft: ({ context, event }) =>
      event.type === 'handed' && event.outcome === 'missing' && context.reminders < REMINDERS,
    continueLeft: ({ context }) => context.continues < CONTINUES,
    nudgeable: ({ context }) => context.hold !== 'gone', // an archived or deleted chat takes nothing: Stop or Resume
    haltTriesLeft: ({ context }) => context.halts + 1 < HALT_TRIES,
    haltTriesSent: ({ context }) => context.halts >= HALT_TRIES,
    haltChecksLeft: ({ context }) => context.checks + 1 < HALT_CHECKS,
  },
  actions: {
    owe: (_args, _effect: Effect | null) => undefined, // recorded by the agent from the transition's actions
    blockFrom: assign({ blockedFrom: (_, params: { from: Stage }) => params.from }),
    rememberRisk: assign({
      risky: ({ event }) => event.type === 'planned' && event.risky,
      split: ({ event }) => event.type === 'planned' && event.split === true,
    }),
    rememberVerdict: assign({ verdict: ({ event }) => (event.type === 'reviewed' ? event.verdict : '') }),
    rememberHold: assign({ hold: ({ event }) => (event.type === 'stalled' ? event.why : '') }),
    clearHold: assign({ hold: '' as const }),
    startWaiting: assign({ waiting: true }),
    stopWaiting: assign({ waiting: false }),
    countReview: assign({ reviews: ({ context }) => context.reviews + 1 }),
    countRound: assign({ rounds: ({ context }) => context.rounds + 1 }),
    resetRounds: assign({ rounds: 0 }),
    freshTries: assign({ sendBacks: 0, reminders: 0, continues: 0, hold: '' as const }),
    countSendBack: assign({ sendBacks: ({ context }) => context.sendBacks + 1 }),
    countReminder: assign({ reminders: ({ context }) => context.reminders + 1 }),
    countContinue: assign({ continues: ({ context }) => context.continues + 1 }),
    holdRestart: assign({ hold: 'restart' }),
    countHalt: assign({ halts: ({ context }) => context.halts + 1, checks: 0 }),
    countCheck: assign({ checks: ({ context }) => context.checks + 1 }),
    rememberHaltWhy: assign({ haltWhy: ({ event }) => ('why' in event ? clipWords(event.why, 300) : '') }),
    nextAttempt: assign({
      attempt: ({ context }) => context.attempt + 1,
      rounds: 0,
      reviews: 0,
      verdict: '',
      blockedFrom: null,
      halts: 0,
      checks: 0,
      haltWhy: '',
      sendBacks: 0,
      reminders: 0,
      continues: 0,
      hold: '',
    }),
  },
}).createMachine({
  id: 'pipeline',
  initial: 'queued',
  context: ({ input }) => ({
    settings: input.settings,
    attempt: input.attempt ?? 1,
    rounds: 0,
    reviews: 0,
    blockedFrom: null,
    verdict: '',
    risky: false,
    split: false,
    halts: 0,
    checks: 0,
    haltWhy: '',
    sendBacks: 0,
    reminders: 0,
    continues: 0,
    hold: '',
    waiting: false,
  }),
  states: {
    queued: {
      on: {
        begin: { target: 'planning', actions: owe({ effect: 'startPlan' }) },
        resumed: [
          { guard: 'toPlan', target: 'plan_ok' },
          { guard: 'toWork', target: 'working', actions: owe({ effect: 'goAhead' }) },
          { guard: 'toFinish', target: 'finishing', actions: FINISH },
          { target: 'pr_open', actions: owe({ effect: 'prReady' }) },
        ],
        ...STOPPABLE,
      },
    },
    planning: {
      ...watched('planning'),
      on: {
        planned: [
          { guard: 'planNeedsOk', target: 'plan_ok', actions: 'rememberRisk' },
          { target: 'working', actions: ['rememberRisk', ...GO_AHEAD] },
        ],
        question: QUESTION('planning'),
        ...STOPPABLE,
      },
    },
    plan_ok: {
      on: {
        plan_answer: [
          {
            guard: 'planChange',
            target: 'planning',
            actions: owe(({ event }) => ({
              effect: 'planChange',
              text: event.type === 'plan_answer' ? (event.text ?? '') : '',
            })),
          },
          { guard: 'planApproved', target: 'working', actions: GO_AHEAD },
          { target: 'stopping' },
        ],
        ...STOPPABLE,
      },
    },
    working: {
      ...watched('working'),
      on: {
        pr_opened: { target: 'pr_open', actions: owe({ effect: 'prReady' }) },
        finished: { target: 'done' },
        question: QUESTION('working'),
        ...MERGED,
        ...STOPPABLE,
      },
    },
    pr_open: {
      on: {
        review_started: { target: 'reviewing', actions: owe({ effect: 'startReview' }) },
        ...TOLD,
        steered: { target: 'working' }, // its PR is not out of draft yet: handed over again
        ...MERGED,
        ...STOPPABLE,
      },
    },
    reviewing: {
      ...watched('reviewing'),
      on: {
        reviewed: [
          { guard: 'approved', target: 'merge_ok', actions: 'rememberVerdict' },
          {
            guard: 'roundsLeft',
            target: 'fixing',
            actions: ['rememberVerdict', 'countRound', owe({ effect: 'findings' })],
          },
          { target: 'blocked', actions: ['rememberVerdict', { type: 'blockFrom', params: { from: 'reviewing' } }] },
        ],
        review_fallback: { actions: owe({ effect: 'startReview' }) },
        moved: { actions: ['countReview', owe({ effect: 'startReview' })] }, // a push during the agent's own review
        question: QUESTION('reviewing'),
        ...MERGED,
        ...STEERED,
        ...STOPPABLE,
      },
    },
    fixing: {
      ...watched('fixing'),
      on: {
        fixed: { target: 'reviewing', actions: ['countReview', owe({ effect: 'startReview' })] },
        waits: { target: 'merge_ok', actions: 'startWaiting' },
        question: QUESTION('fixing'),
        ...MERGED, // also a merge that was on its way as its owner asked for a change
        ...STOPPABLE,
      },
    },
    merge_ok: {
      exit: 'stopWaiting',
      on: {
        wait_over: { guard: 'waiting', actions: 'stopWaiting' },
        checks_failed: [
          { guard: 'waitingRoundsLeft', target: 'fixing', actions: ['countRound', owe({ effect: 'findings' })] },
          { guard: 'waiting', target: 'blocked', actions: { type: 'blockFrom', params: { from: 'reviewing' } } },
        ],
        merge_answer: [{ guard: 'mergeYes', target: 'merging', actions: owe({ effect: 'merge' }) }, {}], // a no leaves it open
        auto_merge: { guard: 'mayAutoMerge', target: 'merging', actions: owe({ effect: 'merge' }) },
        merged: MERGED_BY_RUN,
        moved: { target: 'reviewing', actions: ['countReview', owe({ effect: 'startReview' })] },
        ...STEERED,
        ...STOPPABLE,
      },
    },
    merging: {
      on: {
        merged: MERGED_BY_RUN,
        merge_failed: { target: 'merge_ok' },
        ...STEERED,
        fail: { target: 'failed' },
      },
    },
    finishing: {
      ...watched('finishing'),
      on: {
        finished: { target: 'merged' },
        question: QUESTION('finishing'),
        ...STOPPABLE,
      },
    },
    merged: { type: 'final' },
    done: { type: 'final' },
    blocked: {
      on: {
        // the owner's answer goes back to where the question came from; after the fix rounds ran out, to a new fix
        answered: [
          { guard: 'fromReview', target: 'fixing', actions: ['resetRounds', ANSWER] },
          { guard: 'fromPlanning', target: 'planning', actions: ANSWER },
          { guard: 'fromFixing', target: 'fixing', actions: ANSWER },
          { guard: 'fromFinishing', target: 'finishing', actions: ANSWER },
          { target: 'working', actions: ANSWER },
        ],
        // the same way, with nothing to tell the chat
        went_on: [
          { guard: 'fromReview', target: 'fixing', actions: 'resetRounds' },
          { guard: 'fromPlanning', target: 'planning' },
          { guard: 'fromFixing', target: 'fixing' },
          { guard: 'fromFinishing', target: 'finishing' },
          { target: 'working' },
        ],
        merged: [
          { guard: 'mergedOpen', target: 'finishing', actions: [owe({ effect: 'endReview' }), FINISH] },
          { guard: 'mergedAnew', target: 'merged', actions: owe({ effect: 'endReview' }) },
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
// stage's chat needs its owner (none: active); one saved before holds were named comes back held as quiet.
// Loose: a saved run keeps the keys an older version wrote. A context saved before some fields existed lacks them.
export const SavedRun = z.looseObject({
  stage: Stage,
  halt: z.enum([...HaltShown.options, 'halting']).optional(),
  stuck: z.literal(true).optional(),
  context: PipelineContext.partial({
    reviews: true,
    halts: true,
    checks: true,
    haltWhy: true,
    split: true,
    sendBacks: true,
    reminders: true,
    continues: true,
    hold: true,
    waiting: true,
  }),
});
export type SavedRun = z.infer<typeof SavedRun>;

export function begin(settings: PipelineSettings, attempt = 1): PipelineSnapshot {
  return initialTransition(pipeline, { settings, attempt })[0];
}

// The next snapshot and the effects the move owes; an event the run's stage does not take is a bug, so it throws.
export function step(snapshot: PipelineSnapshot, event: PipelineEvent): [PipelineSnapshot, Effect[]] {
  if (!snapshot.can(event)) throw new Error(`a run in ${stageOf(snapshot)} cannot take ${event.type}`);
  const [next, actions] = transition(pipeline, snapshot, event);
  const owed = actions.filter((a) => a.type === 'owe').map((a) => a.params as Effect | null);
  return [next, owed.filter((e): e is Effect => e !== null)];
}

// The next snapshot alone.
export function move(snapshot: PipelineSnapshot, event: PipelineEvent): PipelineSnapshot {
  return step(snapshot, event)[0];
}

export function save(snapshot: PipelineSnapshot): SavedRun {
  const halt = haltOf(snapshot);
  const stuck = stuckOf(snapshot) ? { stuck: true as const } : {};
  return { stage: stageOf(snapshot), ...(halt ? { halt } : {}), ...stuck, context: snapshot.context };
}

export function restore(saved: SavedRun): PipelineSnapshot {
  const context = PipelineContext.parse({
    reviews: saved.context.rounds, // saved before it was counted: its hand-overs were named after the rounds
    halts: 0,
    checks: 0,
    haltWhy: '',
    split: false,
    sendBacks: 0,
    reminders: 0,
    continues: 0,
    hold: '',
    waiting: false,
    ...saved.context,
  });
  if (saved.stuck && !context.hold) context.hold = 'quiet';
  const halt = saved.halt === 'halting' ? 'requesting' : saved.halt;
  let value: string | Record<string, string> = saved.stage;
  if (CHAT_STAGES.includes(saved.stage)) value = { [saved.stage]: saved.stuck ? 'stuck' : 'active' };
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

// Whether a run in a chat stage is stuck there, waiting on its owner (its context's hold says why).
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
  const { settings, waiting } = snapshot.context;
  if (stage === 'merge_ok' && settings.merge === 'ask' && !mergeAnswered && !waiting) return 'merge';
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
