// The agent's own queue (Valkey inside its container, /run/agent/queue.sock): what the Accounts app does in the
// background, each kind a job with retries that the hub shows and can retry.
import type { JobLink } from '@agentlab/contracts/jobs';
import { defineJob } from '@agentlab/queue';
import { toAgent } from '@agentlab/contracts/docket-link';
import { z } from 'zod';

export const AGENT = 'agent';
export const DOCKET = 'docket';
export const MAX_TRIES = 5; // a "continue" T3 refused is tried again each minute, then given up

// A job's T3 chat as its link (the hub makes it a link into this agent's T3); none before the chat started.
function chat(thread: string): JobLink | undefined {
  return thread ? { label: 'T3 chat', thread } : undefined;
}

function short(text: string): string {
  return text.length > 60 ? `${text.slice(0, 59)}…` : text;
}

// Say "continue" to a chat a usage limit stopped, once the limit has reset (a delayed job; its id names the stopped run,
// so each stopped run gets one).
export const resume = defineJob({
  queue: AGENT,
  name: 'resume',
  schema: z.object({
    run: z.string(),
    thread: z.string(),
    title: z.string(),
    stopped: z.number(),
    resetsAt: z.number().nullable(),
    due: z.number(),
    by: z.enum(['schedule', 'hub']),
  }),
  title: (d) => (d.title ? `Continue “${d.title}” after its usage limit` : 'Continue a chat after its usage limit'),
  link: (d) => chat(d.thread),
  options: { attempts: MAX_TRIES, backoff: { type: 'fixed', delay: 60_000 }, removeOnComplete: { age: 3 * 86400 } },
});

// A finished PR review's worktrees, dropped (they only read the code, so nothing in them is kept).
export const release = defineJob({
  queue: AGENT,
  name: 'release',
  schema: z.object({ thread: z.string().min(1) }),
  title: () => 'Drop the worktrees of a finished PR review',
  link: (d) => chat(d.thread),
  // its id (the chat) dedupes only while it waits or runs: a later review in the same chat is released again
  options: { attempts: 3, removeOnComplete: true },
});

const RunId = z.string().min(1);
const Pr = z.object({ repo: z.string(), number: z.number(), url: z.string() });
const Card = { card: z.string().default(''), cardUrl: z.string().default('') }; // its Docket card (ENG-12) and page

// A Docket run's reconciler (docket/reconcile.ts), one job per run under its id: it looks at the run's chat, files,
// companion hand-over and PR, moves the run, and waits delayed until it looks again; it ends while the run waits on
// its owner, whose answer queues it again.
export const docketTick = defineJob({
  queue: DOCKET,
  name: 'docket-tick',
  schema: z.object({ runId: RunId, ...Card }),
  title: (d) => `Follow ${d.card || `the Docket run ${d.runId}`}`,
  link: (d) => (d.cardUrl ? { label: d.card || 'Docket card', href: d.cardUrl } : undefined),
  options: { attempts: 1000, backoff: { type: 'exponential', delay: 5000 }, removeOnComplete: true, removeOnFail: 50 },
});

export const LANE_WORDS = { t3: 'its chats', gh: 'GitHub', link: 'Docket' } as const;
// A Docket run's effects in one lane (docket/effects.ts), in order, one job per run and lane under its id; each effect
// is idempotent, so a job picked up again after a crash does what is left.
export const docketEffects = defineJob({
  queue: DOCKET,
  name: 'docket-effects',
  schema: z.object({ runId: RunId, lane: z.enum(['t3', 'gh', 'link']), ...Card }),
  title: (d) => `Do what ${d.card || `the Docket run ${d.runId}`} owes ${LANE_WORDS[d.lane]}`,
  link: (d) => (d.cardUrl ? { label: d.card || 'Docket card', href: d.cardUrl } : undefined),
  options: { attempts: 1000, backoff: { type: 'exponential', delay: 5000 }, removeOnComplete: true, removeOnFail: 50 },
});

// Before the reconciler: one step of a Docket run. A job of it left in the queue by an upgrade only ticks its run.
export const pipelineStep = defineJob({
  queue: DOCKET,
  name: 'pipeline-step',
  schema: z.looseObject({ runId: RunId, step: z.string(), ...Card }),
  title: (d) => `Follow ${d.card || `the Docket run ${d.runId}`} (its ${d.step} step from before an upgrade)`,
  link: (d) => (d.cardUrl ? { label: d.card || 'Docket card', href: d.cardUrl } : undefined),
});

// Before the reconciler: a Docket run's watch on its chat. A job of it left in the queue by an upgrade only ticks its
// run (the stall watch is part of the tick now).
export const pipelineStall = defineJob({
  queue: DOCKET,
  name: 'pipeline-stall',
  schema: z.looseObject({ runId: RunId, ...Card }),
  title: (d) => `Follow ${d.card || `the Docket run ${d.runId}`} (its stall watch from before an upgrade)`,
  link: (d) => (d.cardUrl ? { label: d.card || 'Docket card', href: d.cardUrl } : undefined),
  options: { removeOnComplete: true, removeOnFail: true },
});

// A companion's chat for an @mention on Docket; the reply goes back as its comment.
export const mentionRun = defineJob({
  queue: DOCKET,
  name: 'mention-run',
  // thread: the chat it started, for its link and for a cancel to stop (the run's state is its machine's, in runs.db)
  schema: toAgent.runMention.input.extend({ thread: z.string().default('') }),
  title: (d) => `Answer @${d.companion ?? 'agent'} on ${d.issue.identifier}: “${short(d.issue.title)}”`,
  link: (d) => chat(d.thread) ?? { label: d.issue.identifier, href: d.issue.url },
});

// A mention's state for the Docket service, retried while the link is down. (A run's stage went this way before its
// reports moved to the run's outbox: one left in the queue by an upgrade is sent as the link's report, which reads its
// time in seconds.)
export const docketReport = defineJob({
  queue: DOCKET,
  name: 'docket-report',
  schema: z.discriminatedUnion('kind', [
    z.looseObject({ kind: z.literal('stage'), runId: RunId, stage: z.string(), pr: Pr.optional() }),
    z.object({
      kind: z.literal('mention'),
      mentionId: z.string().min(1),
      state: z.enum(['started', 'answered', 'failed']),
      thread: z.string().optional(),
      reason: z.string().optional(),
    }),
  ]),
  title: (d) =>
    d.kind === 'stage'
      ? `Tell Docket a card's run is now ${d.stage.replaceAll('_', ' ')}`
      : `Tell Docket an @mention was ${d.state === 'started' ? 'taken up' : d.state}`,
  link: (d) =>
    d.kind === 'mention'
      ? chat(d.thread ?? '')
      : d.pr
        ? { label: `${d.pr.repo}#${d.pr.number}`, href: d.pr.url }
        : undefined,
  options: { attempts: 20, backoff: { type: 'exponential', delay: 5000 } },
});

// The code index's own queue (codeindex-job.ts): its worker takes one job at a time, so one repository is indexed at once.
export const CODE_INDEX = 'code-index';

const INDEX_WHY = { first: 'Index', changed: 'Update the index of', nightly: 'Update the index of' } as const;

// One repository's code index, built the first time and updated after that. It never fails (its repository keeps what
// went wrong, and the index loop decides when to try again), and one that does anyway is not kept to show as failed.
export const codeIndex = defineJob({
  queue: CODE_INDEX,
  name: 'code-index',
  schema: z.object({ repo: z.string().min(1), why: z.enum(['first', 'changed', 'nightly']) }),
  title: (d) => `${INDEX_WHY[d.why]} ${d.repo.split('/').at(-1) ?? d.repo} for code search`,
  options: { attempts: 1, removeOnComplete: { age: 86400 }, removeOnFail: true },
});

// Each night: a code-index job for every T3 project repository that changed since it was last indexed.
export const codeIndexNightly = defineJob({
  queue: CODE_INDEX,
  name: 'code-index-nightly',
  schema: z.object({}),
  title: () => 'Bring the code indexes up to date',
  options: { removeOnComplete: { age: 86400 }, removeOnFail: true },
});

export const DEFS = [
  resume,
  release,
  docketTick,
  docketEffects,
  pipelineStep,
  pipelineStall,
  mentionRun,
  docketReport,
  codeIndex,
  codeIndexNightly,
];
