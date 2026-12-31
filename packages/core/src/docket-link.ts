// The Docket link: the Docket service opens one WebSocket into each agent's Accounts app (ws://agent-<id>:8790 +
// LINK_PATH, its key in KEY_HEADER), and both then call each other over it (link.ts). The agent is whoever the
// service dialled, so an agent can never speak for another; what it may see is decided by the service.
import { buildCalls } from './builds.ts';
import {
  Actor,
  Ask,
  Criterion,
  HANDLE,
  Halt,
  PLAN_COUNT,
  RESUME_TO,
  Resumable,
  RunWait,
  RUN_TEXT,
  STOP_CAUSES,
  Stage,
  Tool,
} from './docket-model.ts';
import { z } from 'zod';
import { TIERS } from './model-rules.ts';
import { call, Done } from './rpc.ts';

export const LINK_PATH = '/api/docket/link';
export const KEY_HEADER = 'x-docket-key'; // ~/.config/agent/docket-link-key, compared in constant time
export const REFUSED = 4401; // the close code an agent answers a wrong key with: the service stops dialling it
export const ASK_MAX = 40_000; // an ask's text (a whole plan, or a question), characters

const Handle = z.string().regex(HANDLE);
const Id = z.string().min(1).max(100);
const JsonRpc = z.record(z.string(), z.unknown()); // one MCP message, passed through as is

// What an agent keeps of a run's issue: its ids and its card (how people and logs name it); the rest is read from Docket.
export const IssueRef = z.object({
  id: Id.optional(), // Docket's own id, which never changes (absent in runs started before it was sent)
  identifier: z.string(), // ENG-12: changes when the issue moves board or Linear renames it
  url: z.string(), // the issue on the hub
  board: z.object({ id: Id }),
});

// One comment of an issue as a run's chats read it; owner: the agent's own owner wrote it.
export const BriefComment = z.object({
  by: z.string(),
  at: z.number(), // epoch ms
  body: z.string(),
  owner: z.boolean(),
  id: Id,
});
export type BriefComment = z.infer<typeof BriefComment>;

export const IssueBrief = IssueRef.extend({
  // oldest first, the newest kept (none: a Docket from before them, or a brief that carries none)
  comments: z.array(BriefComment).max(100).optional(),
  olderComments: z.number().int().min(0).optional(), // how many older ones are left out
  title: z.string(),
  body: z.string(),
  board: z.object({ id: Id, key: z.string(), name: z.string() }),
  labels: z.array(z.string()),
  priority: z.number().int().min(0).max(4),
});

// A report from an agent from before atMs said `at` in epoch seconds: the one place it becomes ms.
function legacyAt(input: unknown): unknown {
  if (typeof input !== 'object' || input === null || 'atMs' in input || !('at' in input)) return input;
  const { at, ...rest } = input;
  return { ...rest, atMs: typeof at === 'number' ? Math.round(at * 1000) : at };
}

// Served by the Docket service; the agent calls them.
export const toDocket = {
  ...buildCalls, // shared builds (builds.ts)
  // one message from a chat's MCP client; the tools it gets are the companion's (granted thread) or the agent's own
  mcp: call({
    method: 'POST',
    path: 'mcp',
    // run: the Docket run the chat works for, when it is a run's own chat
    // environment: the agent's T3 environment id, which with the thread makes the chat's link
    input: z.object({
      thread: z.string(),
      environment: z.string().max(200).optional(),
      companion: Handle.optional(),
      run: Id.optional(),
      message: JsonRpc,
    }),
    output: z.object({ message: JsonRpc.nullable() }),
  }),
  // the agent's companions as Docket knows them, the tools of its own chats and the repositories in its workspace (a
  // folder each, with its origin's owner/name on GitHub, '' : none there); sent on connect and on every change
  companions: call({
    method: 'POST',
    path: 'companions',
    input: z.object({
      own: z.array(Tool),
      repos: z
        .array(z.object({ folder: z.string().max(200), github: z.string().max(200) }))
        .max(200)
        .default([]),
      companions: z.array(
        z.object({ handle: Handle, displayName: z.string(), tools: z.array(Tool), bot: z.string() }), // bot: '' = none
      ),
    }),
    output: Done,
  }),
  // a pipeline run moved; the agent keeps its reports in an outbox and sends each run's in order, until the service
  // has them: seq counts a run's reports, and one the service has seen (sent again, or late) changes nothing
  report: call({
    method: 'POST',
    path: 'report',
    input: z.preprocess(
      legacyAt,
      z.object({
        runId: Id,
        seq: z.number().int().min(1).optional(), // none: an agent from before the outbox, its reports checked by stage
        stage: Stage,
        atMs: z.number().int(), // epoch ms, the agent's clock
        detail: z.string().max(RUN_TEXT.detail).default(''),
        climbed: z.string().max(600).optional(), // who asked for the strongest model and why, for the issue's activity
        pr: z.object({ repo: z.string(), number: z.number().int(), url: z.string() }).optional(),
        ask: z.object({ kind: Ask, text: z.string().max(ASK_MAX) }).optional(),
        // the plan ends without a pull request, what a done run without one did or found, and what says the issue is
        // done with the proofs so far (none: left as it was)
        noPr: z.boolean().optional(),
        result: z.string().max(RUN_TEXT.result).optional(),
        doneWhen: z.array(Criterion).max(PLAN_COUNT.doneWhen).optional(),
        // the agent's last word on a finished run, commented on its issue once (the same report again adds nothing)
        said: z.string().max(20_000).optional(),
        picked: z.string().max(300).optional(), // why the agent picked the repository the run works in
        // a stopped or failed run's chats: halting, halted, or stuck (why: the last try's error)
        halt: z.object({ state: Halt, why: z.string().max(1000) }).optional(),
        // why a queued run has not started yet (none: nothing holds it); on a running stage, a usage limit holding its
        // chat (null: it lifted; none: left as it was), told on its own so the stage's detail stays
        wait: RunWait.nullable().optional(),
        // the first report of a run that went on before Docket knew it (filed late): any stage is taken
        caughtUp: z.boolean().optional(),
        // a stopped or failed run's issue has a chat to go back to (sent with every such report; none: not said)
        resumable: Resumable.optional(),
        // the same, and why the run is over and by whom, kept by the agent's run as it ends (none: an agent from before;
        // the service still works these out itself until every agent says them)
        resumeTo: z.enum(RESUME_TO).optional(),
        stopCause: z.enum(STOP_CAUSES).optional(),
        stopBy: z.string().max(300).optional(), // the person (email) or the service that ended it
        // a stopped run with nothing left to do: why, said on its issue as it is canceled (none: the issue stays open)
        closes: z.string().max(4000).optional(),
      }),
    ),
    output: Done,
  }),
  // an issue the agent has a run for, as it is now (none: Docket has no such issue, or none of this agent's runs is for
  // it); an agent from before the call keeps an issue's content in its runs, and a Docket from before it answers 404
  issue: call({
    method: 'POST',
    path: 'issue',
    input: z.object({ id: Id }),
    output: z.object({ issue: IssueBrief.nullable() }),
  }),
  // something the agent found and works on by itself (a PR watch's problem): an issue on its owner's own board, assigned
  // to the agent, with the run the agent starts for it under runId; the same call again gives the same issue
  file: call({
    method: 'POST',
    path: 'file',
    input: z.object({ runId: Id, title: z.string().min(1).max(200), body: z.string().max(20_000) }),
    output: z.object({ issue: IssueBrief }),
  }),
  // a plan the owner OK'd with parts: each later part becomes a sub-issue of the run's issue, made once per key
  split: call({
    method: 'POST',
    path: 'split',
    input: z.object({
      runId: Id,
      // a body holds a part's steps, whole
      parts: z.array(z.object({ key: Id, title: z.string().min(1).max(200), body: z.string().max(ASK_MAX) })).max(20),
    }),
    output: z.object({ issues: z.array(z.string()) }), // their identifiers, in the parts' order
  }),
  // a companion's @mention run: its chat started, answered (its reply is a comment through the mcp call) or failed
  mention: call({
    method: 'POST',
    path: 'mention',
    input: z.object({
      mentionId: Id,
      seq: z.number().int().min(1).optional(), // the run's report number (started 1, then answered or failed 2); none: an older agent
      state: z.enum(['started', 'answered', 'failed']),
      thread: z.string().optional(),
      reason: z.string().max(2000).optional(),
    }),
    output: Done,
  }),
} as const;

// Served by the agent's Accounts app; the Docket service calls them from jobs in its own queue, so the agent
// dedupes by mentionId and runId.
export const toAgent = {
  hello: call({ method: 'GET', path: 'hello', input: z.object({}), output: z.object({ agent: z.string() }) }),
  // what the agent's T3 says of the chats cards are on; it fails when T3 can't be read
  chats: call({
    method: 'POST',
    path: 'chats',
    input: z.object({ threads: z.array(z.string()).max(1000) }),
    output: z.object({
      chats: z.array(
        z.object({
          thread: z.string(),
          state: z.enum(['live', 'archived', 'deleted']),
          quietSince: z.number(), // its or a chat it started: the newest change, run or message (epoch ms, 0: unknown)
          busy: z.boolean(), // a run, a question, a scheduled task or a snooze: not dead however quiet
        }),
      ),
    }),
  }),
  // run the mentioning person's companion on this agent, in its role, with the issue as context
  runMention: call({
    method: 'POST',
    path: 'run-mention',
    input: z.object({
      mentionId: Id,
      companion: Handle.optional(), // none: the agent itself answers, with its own chats' tools
      root: Id.optional(), // the thread's first comment: a run with the same root and companion goes on in its chat
      issue: IssueBrief,
      comment: z.object({ id: Id, body: z.string(), by: Actor, byName: z.string() }),
    }),
    output: Done,
  }),
  // an issue assigned to this agent entered a Ready status on a board with the pipeline on
  startRun: call({
    method: 'POST',
    path: 'start-run',
    input: z.object({
      runId: Id,
      issue: IssueBrief,
      companion: Handle.optional(), // the role it works the issue in
      // what else may tell the agent the repository when the settings name none: the comments, the links (PRs too)
      hints: z
        .object({ comments: z.array(z.string()).max(50), links: z.array(z.string()).max(50) })
        .default({ comments: [], links: [] }),
      settings: z.object({
        repo: z.string().optional(),
        plans: z.enum(['always', 'risky', 'never']),
        merge: z.enum(['ask', 'low_risk', 'never']),
        rounds: z.number().int().min(0).max(10),
      }),
      // the owner's Resume: go back to the issue's chat and plan, and fail if there is none (a Start goes back to one
      // when it finds one, else plans in a new chat)
      resume: z.boolean().default(false),
      // the issue's earlier runs: the chat to go back to is one of theirs, whatever the issue was called then
      earlier: z.array(Id).max(200).default([]),
    }),
    output: Done,
  }),
  // the agent's owner answered the run's ask; a merge's yes arrives only after its 6 s Undo has passed
  decide: call({
    method: 'POST',
    path: 'decide',
    // text: the owner's words (a changed plan, the answer to a question)
    input: z.object({
      runId: Id,
      ask: Ask,
      yes: z.boolean(),
      by: z.string(),
      text: z.string().max(2000).optional(),
      strongest: z.boolean().optional(), // a plan sent back: write the new one on the deep tier
      build: z.enum(TIERS).optional(), // a plan OK'd: the tier its work goes to, over the plan's own size
    }),
    output: Done,
  }),
  stopRun: call({ method: 'POST', path: 'stop-run', input: z.object({ runId: Id, by: z.string() }), output: Done }),
  // a run's merged pull request, on a board that watches merged work; once per pull request, whatever watches it already
  watchMerged: call({
    method: 'POST',
    path: 'watch-merged',
    input: z.object({ runId: Id, pr: z.string().max(500) }),
    output: Done,
  }),
} as const;
