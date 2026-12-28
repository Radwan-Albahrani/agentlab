// A hit's way to a fix, as a machine: triage (the wake reads the evidence) -> drafting (a run plans and writes it,
// fix-runs.ts) -> pr_open (its draft PR as the owner, going back and forth with its review) -> reviewed (approved with
// nothing left open and CI not failing) -> waiting_owner (one card: Merge / Not now) -> merging (6 s for an Undo) ->
// merge_running (GitHub merges it; no Undo) -> merged. A head that moves while it waits for the owner (they asked for a
// change) is reviewed and offered again (moved, a new round). Triage may end
// it at once (dismissed: noise or not this PR, or an issue of this PR that another issue's fix PR covers: coveredBy);
// the owner may decline; failed says why. Nothing merges without the
// owner's tap, and the merge runs as the owner.
// A colleague's open PR that already fixes the issue is adopted instead of drafting one (drafting -> pr_open, `adopted`
// set): the chat reviews it without posting anything on it, a changes verdict asks nothing of the owner but to read the
// findings (changes_asked; they may merge it on GitHub), a head that moves is reviewed again (moved), and once it is
// merged, by the owner's Merge or on GitHub, it goes on to released (in production) and confirmed (a check after its
// release no longer saw the issue). A PR that fixes it and is already merged, a colleague's or the owner's own, is
// adopted straight into merged (adopted_merged) and followed the same way; so is the owner's own fix once merged. A PR
// another hit already holds covers the new one (coveredBy), so it is followed and told once. Pure; the hit's row keeps
// the snapshot.
import { NextStep, type FixState } from '@agentlab/core/watch';
import { assign, initialTransition, setup, transition, type SnapshotFrom } from 'xstate';
import { z } from 'zod';

export { FIX_STATES, type FixState } from '@agentlab/core/watch';

export const FixPr = z.object({
  repo: z.string(),
  number: z.number(),
  url: z.string(),
});
export type FixPr = z.infer<typeof FixPr>;

export const Adopted = z.object({
  by: z.string(), // the PR's author
  title: z.string(),
});
export type Adopted = z.infer<typeof Adopted>;

// Loose: a saved context keeps the keys an older version wrote; one saved before a field existed gets its default.
export const FixContext = z.looseObject({
  verdict: z.enum(['', 'ours', 'not_ours', 'noise']),
  summary: z.string(), // triage's words: what broke and why
  happened: z.string().default(''), // the same in one plain sentence, for the owner
  next: NextStep.nullable().default(null), // what triage says happens next
  body: z.string().default(''), // the issue's text, written for someone who knows nothing of the watch
  fixedBy: z.number().default(0), // the PR triage says already fixes it, taken instead of starting a run (0: none)
  pr: FixPr.nullable(),
  sha: z.string(), // the commit the review saw (the head when it was opened, without a review): the merge takes only it
  review: z.enum(['', 'approve', 'changes', 'none']),
  reviewUrl: z.string(),
  why: z.string(), // why it failed, or the last merge refusal
  by: z.string(), // who merged or declined
  approval: z.string(), // the owner's signed Merge (approval.ts), read again before GitHub is asked to merge
  coveredBy: z.string().default(''), // the hit whose fix PR also fixes this one, '' when it has its own
  adopted: Adopted.nullable().default(null), // set when the PR is a colleague's that the watch took instead of drafting one
  findings: z.string().default(''), // what the review of an adopted PR found
  releasedAt: z.number().default(0), // epoch ms an adopted PR reached production, 0 before
  round: z.number().default(0), // how many times its head moved after a review: each round has a review of its own
  run: z.string().default(''), // the run that makes it ('' : none, such as a colleague's PR)
  leftRun: z.string().default(''), // the run it had before a colleague's PR was adopted: a Resume goes back to it
  card: z.string().default(''), // its issue on the hub: the run's, or the one filed when it isn't the PR's ('' : it has none)
  chats: z.array(z.string()).default([]), // the run's chats, the one that wrote it first
  asked: z.string().default(''), // the run's question the owner has now ('' : none)
  question: z.string().default(''), // that question, in the watch's words
  nudges: z.number().default(0), // how often its stuck chat was told to go on
  ci: z.boolean().default(false), // CI was green when it was offered
  retriaged: z.boolean().default(false), // its triage did not come back once: the next failure is told
});
export type FixContext = z.infer<typeof FixContext>;

export type FixEvent =
  | {
      type: 'verdict';
      verdict: 'ours' | 'not_ours' | 'noise';
      summary: string;
      card?: string;
      body?: string;
      fixedBy?: number;
      happened?: string;
      next?: NextStep | null;
    } // card: the issue filed for one that isn't ours
  // ours too, but the fix PR of the hit `by` fixes it together
  | { type: 'covered'; by: string; summary: string; body?: string; happened?: string; next?: NextStep | null }
  | { type: 'pr_opened'; pr: FixPr; sha: string }
  | { type: 'adopted'; pr: FixPr; sha: string; by: string; title: string } // an open PR of someone else fixes it
  | { type: 'adopted_merged'; pr: FixPr; sha: string; by: string; title: string; mergedBy: string } // a PR that fixes it is already merged
  | { type: 'moved'; sha: string } // the PR's head moved: it is reviewed again
  | { type: 'reviewed'; verdict: 'approve' | 'changes'; url: string; sha: string; findings?: string } // sha: the commit the review saw
  | { type: 'review_skipped'; why: string } // no companion could review it: the owner reads it themselves
  | { type: 'offered' } // the owner's card is out
  | { type: 'merge'; by: string; approval: string } // approval: the owner's signed Merge, checked again when it runs
  | { type: 'undo' } // the owner took the merge back within its 6 s
  | { type: 'run' } // the 6 s are over: GitHub is asked to merge, too late for an Undo
  | { type: 'merged' }
  | { type: 'released'; at: number } // an adopted PR is in production
  | { type: 'confirmed' } // a check after its release no longer saw the issue
  | { type: 'merge_failed'; why: string }
  | { type: 'decline'; by: string }
  | { type: 'failed'; why: string }
  | { type: 'stopped'; why: string } // the owner stopped the watch: nothing more runs or is offered
  | { type: 'resumed' }; // the owner resumed its run on the card: the watch goes on with it

// The owner handed the run back to the agent: from a colleague's PR it had adopted, to its own run's draft; else where
// its PR is open already, or back to drafting.
const BACK = { guard: 'leftARun', target: 'drafting', actions: ['back', 'again'] } as const;
const RESUMED = {
  resumed: [
    BACK,
    { guard: 'runWithPr', target: 'pr_open', actions: 'again' },
    { guard: 'runAlone', target: 'drafting', actions: 'again' },
  ],
} as const;

// Every fix not yet merging on GitHub ends with its watch.
const STOPPED = { stopped: { target: 'dismissed', actions: 'why' } } as const;

export const fixMachine = setup({
  types: { context: {} as FixContext, events: {} as FixEvent },
  guards: {
    ours: ({ event }) => event.type === 'verdict' && event.verdict === 'ours',
    adopted: ({ context }) => context.adopted !== null,
    own: ({ context }) => context.adopted === null,
    noRun: ({ context }) => context.run === '', // the watch reviews its PR itself
    asksChanges: ({ context }) => context.run === '' && context.review === 'changes',
    leftARun: ({ context }) => context.leftRun !== '',
    runWithPr: ({ context }) => context.run !== '' && context.pr !== null,
    runAlone: ({ context }) => context.run !== '' && context.pr === null,
  },
  actions: {
    again: assign({
      review: '' as const,
      reviewUrl: '',
      findings: '',
      why: '',
      asked: '',
      question: '',
      nudges: 0,
    }),
    back: assign(({ context }) => ({ run: context.leftRun, leftRun: '', adopted: null, pr: null, sha: '' })),
    verdict: assign(({ event }) =>
      event.type === 'verdict'
        ? {
            verdict: event.verdict,
            summary: event.summary.slice(0, 2000),
            happened: event.happened ?? '',
            next: event.next ?? null,
            card: event.card ?? '',
            body: event.body ?? '',
            fixedBy: event.fixedBy ?? 0,
          }
        : {},
    ),
    covered: assign(({ event }) =>
      event.type === 'covered'
        ? {
            verdict: 'ours' as const,
            summary: event.summary.slice(0, 2000),
            happened: event.happened ?? '',
            next: event.next ?? null,
            body: event.body ?? '',
            coveredBy: event.by,
          }
        : {},
    ),
    pr: assign(({ event }) => (event.type === 'pr_opened' ? { pr: event.pr, sha: event.sha } : {})),
    adopt: assign(({ event }) =>
      event.type === 'adopted' || event.type === 'adopted_merged'
        ? { pr: event.pr, sha: event.sha, adopted: { by: event.by.slice(0, 100), title: event.title.slice(0, 300) } }
        : {},
    ),
    moved: assign(({ context, event }) =>
      event.type === 'moved'
        ? { sha: event.sha, review: '' as const, reviewUrl: '', findings: '', why: '', round: context.round + 1 }
        : {},
    ),
    reviewed: assign(({ event }) =>
      event.type === 'reviewed'
        ? {
            review: event.verdict,
            reviewUrl: event.url,
            sha: event.sha,
            findings: (event.findings ?? '').slice(0, 4000),
          }
        : event.type === 'review_skipped'
          ? { review: 'none' as const, why: event.why.slice(0, 500) }
          : {},
    ),
    released: assign(({ event }) => (event.type === 'released' ? { releasedAt: event.at } : {})),
    by: assign(({ event }) =>
      event.type === 'merge'
        ? { by: event.by, approval: event.approval }
        : event.type === 'decline'
          ? { by: event.by }
          : event.type === 'adopted_merged'
            ? { by: event.mergedBy }
            : {},
    ),
    why: assign(({ event }) => ('why' in event ? { why: event.why.slice(0, 500) } : {})),
  },
}).createMachine({
  id: 'fix',
  initial: 'triage',
  context: {
    verdict: '',
    summary: '',
    happened: '',
    next: null,
    body: '',
    fixedBy: 0,
    pr: null,
    sha: '',
    review: '',
    reviewUrl: '',
    why: '',
    by: '',
    approval: '',
    coveredBy: '',
    adopted: null,
    findings: '',
    releasedAt: 0,
    round: 0,
    run: '',
    leftRun: '',
    card: '',
    chats: [],
    asked: '',
    question: '',
    nudges: 0,
    ci: false,
    retriaged: false,
  },
  states: {
    triage: {
      on: {
        verdict: [
          { guard: 'ours', target: 'drafting', actions: 'verdict' },
          { target: 'dismissed', actions: 'verdict' },
        ],
        covered: { target: 'dismissed', actions: 'covered' },
        failed: { target: 'failed', actions: 'why' },
        ...STOPPED,
      },
    },
    drafting: {
      on: {
        pr_opened: { target: 'pr_open', actions: 'pr' },
        adopted: { target: 'pr_open', actions: 'adopt' },
        adopted_merged: { target: 'merged', actions: ['adopt', 'by'] }, // in already: no review, no Merge offer
        covered: { target: 'dismissed', actions: 'covered' }, // its fix PR is another hit's already
        failed: { target: 'failed', actions: 'why' },
        ...STOPPED,
      },
    },
    pr_open: {
      on: {
        reviewed: { target: 'reviewed', actions: 'reviewed' },
        review_skipped: { target: 'reviewed', actions: 'reviewed' },
        moved: { guard: 'noRun', actions: 'moved' }, // the head moved while it was being reviewed
        merged: { target: 'merged' }, // merged on GitHub before the review was done
        decline: { guard: 'noRun', target: 'declined', actions: 'by' }, // closed on GitHub
        failed: { target: 'failed', actions: 'why' },
        resumed: BACK,
        ...STOPPED,
      },
    },
    reviewed: {
      on: {
        offered: [{ guard: 'asksChanges', target: 'changes_asked' }, { target: 'waiting_owner' }],
        ...STOPPED,
      },
    },
    waiting_owner: {
      on: {
        merge: { target: 'merging', actions: 'by' },
        decline: { target: 'declined', actions: 'by' },
        merged: { target: 'merged' }, // the owner merged it on GitHub
        moved: { target: 'pr_open', actions: 'moved' }, // the owner asked for a change, or a colleague pushed
        ...RESUMED, // offered, then the owner stopped and resumed its run: the offer is withdrawn
        ...STOPPED,
      },
    },
    changes_asked: {
      on: {
        decline: { target: 'declined', actions: 'by' },
        merged: { target: 'merged' }, // the owner merged it on GitHub anyway
        moved: { target: 'pr_open', actions: 'moved' },
        resumed: BACK,
        ...STOPPED,
      },
    },
    merging: {
      on: {
        run: { target: 'merge_running' },
        undo: { target: 'waiting_owner' },
        merge_failed: { target: 'waiting_owner', actions: 'why' }, // its job out of tries before it ran
        ...STOPPED,
      },
    },
    merge_running: {
      on: {
        merged: { target: 'merged' },
        merge_failed: { target: 'waiting_owner', actions: 'why' },
      },
    },
    merged: { on: { released: { target: 'released', actions: 'released' } } },
    released: { on: { confirmed: { target: 'confirmed' } } },
    confirmed: { type: 'final' },
    dismissed: { on: RESUMED }, // one with a run was ended by the owner's Stop on the watch
    declined: {
      on: {
        merged: { guard: 'own', target: 'merged' }, // the owner merged it on GitHub after all
        moved: { guard: 'own', target: 'pr_open', actions: 'moved' }, // "Not now", then the owner had it changed
        ...RESUMED, // "Not now", then the owner resumed its run: they want it after all
      },
    },
    failed: { on: RESUMED },
  },
});

export type FixSnapshot = SnapshotFrom<typeof fixMachine>;

export function freshFix(): FixSnapshot {
  return initialTransition(fixMachine)[0];
}

// A saved context with the fields that rows saved before they existed lack put back to their defaults.
export function completeFix(context: FixContext): FixContext {
  return {
    ...context,
    happened: context.happened || '',
    next: context.next ?? null,
    coveredBy: context.coveredBy || '',
    adopted: context.adopted ?? null,
    findings: context.findings || '',
    releasedAt: context.releasedAt || 0,
    round: context.round || 0,
    run: context.run || '',
    leftRun: context.leftRun || '',
    card: context.card || '',
    chats: Array.isArray(context.chats) ? context.chats : [],
    asked: context.asked || '',
    question: context.question || '',
    nudges: context.nudges || 0,
    ci: context.ci || false,
  };
}

export function restoreFix(state: FixState, context: FixContext): FixSnapshot {
  return fixMachine.resolveState({ value: state, context: completeFix(context) });
}

export function fixState(snapshot: FixSnapshot): FixState {
  return snapshot.value;
}

// The next snapshot; an event its state does not take is a bug, so it throws.
export function moveFix(snapshot: FixSnapshot, event: FixEvent): FixSnapshot {
  if (!snapshot.can(event)) throw new Error(`a fix ${fixState(snapshot)} cannot take ${event.type}`);
  return transition(fixMachine, snapshot, event)[0];
}

// Whether the watch's fix step is done (an adopted PR still goes on from merged to released and confirmed).
export function fixOver(state: FixState): boolean {
  return (
    state === 'merged' ||
    state === 'released' ||
    state === 'confirmed' ||
    state === 'dismissed' ||
    state === 'declined' ||
    state === 'failed'
  );
}
