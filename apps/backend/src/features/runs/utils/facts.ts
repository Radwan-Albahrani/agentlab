// What a Docket run keeps of its own besides its machine (runs.db's runs.facts): the shape of the facts, and the shape a row
// of them can have (a run saved before a fact existed lacks it; pipeline.ts factsFrom puts it back).
import { COMPLEXITY, TIERS } from '@agentlab/core/models';
import { Plan } from '@agentlab/platform/review/triage';
import { z } from 'zod';
import { SavedTurn } from '@/features/runs/turn.machine.ts';
import { Finding, Part } from './handoff.ts';

const Pr = z.object({ repo: z.string(), number: z.number(), url: z.string() });

export const Climb = z.object({
  by: z.enum(['chat', 'sent_back', 'owner']),
  why: z.string(),
  to: z.enum(TIERS).default('deep'),
});
export type Climb = z.infer<typeof Climb>;

export const Facts = z.looseObject({
  project: z.string(), // the workspace folder of the board's repository, or the one the agent picked
  picked: z.string(), // why the agent picked it ('' : the settings named it, or it is the only one)
  approved: z.boolean(), // the plan in its plan chat is OK'd (by the owner, or the board needs none)
  resumed: z.boolean(), // this attempt went back to an earlier run's chat
  reviewBy: z.enum(['', 'agent', 'companion']),
  reviewPlan: Plan.nullable(), // the ladder's sizing of the PR for the agent's own review chat (null: not sized)
  pr: Pr.nullable(),
  branch: z.string(),
  plan: z.array(z.string()),
  parts: z.array(Part), // a plan split into PRs: part 1 is this run's, the others become sub-issues on the OK
  subIssues: z.array(z.string()), // the later parts' issues, once Docket made them
  handed: z.enum(['', 'complete']), // the work was handed over whole (its plan steps done or moved), so a Resume reviews again
  merged: z.boolean(), // its pull request is merged, so a Resume goes on with what "done when" still asks
  finished: z.boolean(), // that was done after the merge, and the run says so on its issue
  moved: z.array(z.object({ step: z.number(), issue: z.string(), why: z.string() })), // plan steps the work moved to new issues
  noPr: z.boolean(), // the plan ends without a pull request
  result: z.string(), // what a run done without a pull request did or found ('' : none)
  // the worktree's HEAD when the plan was handed over: commits past it are work of its own ('' : not read)
  start: z.string(),
  criteriaAsked: z.boolean(), // its plan's prompt asked for "done_when" (not a run from before, nor a followed one)
  // what says the issue is done, with the proof of each met ('' : not yet); byMerge: the merge itself meets it
  doneWhen: z.array(z.object({ text: z.string(), byMerge: z.boolean(), met: z.string() })),
  risk: z.enum(['low', 'normal', 'high']),
  reasons: z.array(z.string()),
  touches: z.array(z.string()),
  // url: the companion's review on GitHub, where its findings are; head: the commit it reviewed, the one a merge pins
  // open: how many findings it leaves open, blocking or not (findings holds those the agent's own review chat wrote out)
  review: z.object({
    summary: z.string(),
    findings: z.array(Finding),
    url: z.string(),
    head: z.string(),
    open: z.number(),
  }),
  // the PR's head when a review last began, and the effect that began it: the commit the agent's own verdict is of
  reviewStart: z.object({ key: z.string(), head: z.string() }),
  // the work as it was handed over: its worktree's HEAD and uncommitted changes, and the PR's head (null: not read yet)
  handedOver: z.object({ head: z.string(), dirty: z.array(z.string()), pr: z.string() }).nullable(),
  talk: z.boolean(), // its owner said something after the hand-over, and the work chat is at it
  prLookedMs: z.number(), // the last look whether the PR was merged on GitHub (epoch ms)
  unfollowed: z.boolean(), // a followed run its follower let go: its asks reach its card like any other run's
  ci: z.enum(['', 'passing', 'failing', 'running']),
  // the checks that failed when the fix round began, or when its chat said they wait for a person
  failing: z.array(z.object({ name: z.string(), url: z.string(), workflow: z.string().optional() })),
  holding: z.enum(['', 'ci']), // an approved review with nothing open whose merge ask waits for CI to finish
  ciLooks: z.number(), // looks at the CI a held verdict waits for
  note: z.string(),
  asked: z.string(), // what it waits on an answer for, in full ('' : nothing)
  passed: z.boolean(), // a followed run's ask that whoever follows it passed on to the owner
  ended: z.string(), // what stopped or failed it, as its card says while its chats halt
  closes: z.string(), // why nothing is left to do on its issue, which is canceled saying so ('' : it stays open)
  reports: z.number(), // how many reports it has made: the next one's seq
  owed: z.number(), // how many effects it has owed, for their keys
  turns: z.record(z.string(), SavedTurn), // its chats' turns, as it follows them
  read: z.record(z.string(), z.string()), // per chat, the newest settled run whose hand-over was read (or found missing)
  activeMs: z.number(), // when it last entered a chat stage or was nudged (epoch ms): its stall watch counts from then
  heldMs: z.number(), // when it was last stuck (epoch ms)
  wait: z.string(), // the wait last told to Docket: a queued run's, or a usage limit holding a chat stage ('' : none)
  waitOn: z.string(), // what its chat last waited on, as told on its card
  // a chat's run a lost connection cut, and when the internet was first seen back after it (0: not yet)
  cut: z.object({ run: z.string(), backMs: z.number() }),
  limitHeldMs: z.number(), // ms a usage limit held the companion's review: they do not count toward companionWaitMs
  limitLookedMs: z.number(), // the last look at the limit while the companion reviews (epoch ms)
  haltReadMs: z.number(), // a halting run's next read of T3 (epoch ms)
  mergeLooks: z.number(), // looks at a merge's running CI
  autoTried: z.boolean(), // the low_risk rule was checked for this approval
  objections: z.array(z.string()), // why the owner sent each plan back, oldest first
  told: z.array(z.string()), // the owner's comments its work chat has been told (commentKey)
  // how hard the plan said the work is, and the steps of another size (by their 1-based number)
  size: z.object({
    level: z.enum(COMPLEXITY),
    why: z.string(),
    mechanical: z.boolean(),
    steps: z.record(z.string(), z.enum(COMPLEXITY)),
  }),
  build: z.enum(['', ...TIERS]), // the tier the owner picked for the work when they OK'd the plan ('': by the plan)
  tier: z.enum(['', ...TIERS]), // the tier its work chat is on ('': unknown, or Token efficiency mode is off)
  // every climb to a stronger tier: in which stage of which attempt, who asked (and why), and whether T3 switched
  climbs: z.array(Climb.extend({ attempt: z.number(), stage: z.string(), switched: z.boolean() })),
  climbing: Climb.nullable(), // a climb the message about to be owed carries out
  plainly: z.string(), // the stage a second request was already answered in ('' : none)
});
export type Facts = z.infer<typeof Facts>;

// A row of facts: every fact optional (and the review's own), and `seq`, the step counter a run from before the outbox kept.
export const StoredFacts = Facts.partial().extend({
  review: Facts.shape.review.partial().nullable().optional(), // a run saved long ago holds null
  seq: z.number().optional(),
});
export type StoredFacts = z.infer<typeof StoredFacts>;
