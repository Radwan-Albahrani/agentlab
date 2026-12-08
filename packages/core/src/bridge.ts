// The companion bridge: what a companion asks its agent's T3 (served by the agent's Accounts app on :8790, keyed by
// that companion's own ~/.config/agent/bridge-keys/<name>.key, sent as X-Agent-Key and compared in constant time).
import { z } from 'zod';
import { effortOfStored, EFFORTS, ModelsView, tierOfStored, TIERS } from './models.ts';
import { call, Done } from './rpc.ts';

export const KEY_HEADER = 'x-agent-key';
export const MAX_TRIAGE = 80_000; // characters of a triage prompt (the quick tier gets 20 000, the others a diff too)

// An effort relative to the model's own levels; a companion of an older release may still send low, medium or high.
const Effort = z.preprocess(effortOfStored, z.enum(EFFORTS));

const Thread = z.object({ thread: z.string().min(1) });
const Message = Thread.extend({ message: z.string() });

export const StartInput = z.object({
  // the companion's job id: a start retried after a timeout gets the chat the first one opened
  requestId: z.string().min(1).max(200),
  project: z.string().min(1).default('/workspace'),
  title: z.string().max(120).optional(),
  message: z.string(),
  companion: z.string().optional(), // its name: the chat gets this companion's Docket tools and role
  tier: z.preprocess(tierOfStored, z.enum(['default', 'leafy', ...TIERS])).default('default'), // default: T3's default model; leafy: the owner's tier for tasks
  effort: Effort.optional(), // the chat's reasoning effort; the model's own default when left out
});

// T3's delivery of a sent message: 'queued' when the chat reads it only after its current step ends
export const Sent = Done.extend({ delivery: z.string().default('') });

export const Handover = z.object({
  id: z.string().min(1), // the run and its attempt: handing the same one back twice is a no-op
  kind: z.enum(['review']), // merges run as the owner in their own agent, never as the companion's GitHub App
  repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  number: z.number().int().positive(),
  // withdrawn: the run no longer wants it (stopped, failed, or its owner stopped the review): its review chat stops
  state: z.enum(['open', 'taken', 'withdrawn']).default('open'),
});

// refused: no GitHub App, or it may not do this on that repository; the agent then does it itself or asks the owner
export const HandBack = z.discriminatedUnion('state', [
  z.object({
    id: z.string().min(1),
    state: z.literal('done'),
    verdict: z.enum(['approve', 'changes']).optional(), // reviews only
    summary: z.string().max(20_000).default(''),
    url: z.string().default(''),
    head: z.string().max(64).default(''), // the commit the review was published at: an unchanged PR keeps its verdict
  }),
  z.object({ id: z.string().min(1), state: z.literal('refused'), problem: z.string().max(2000) }),
  // the owner stopped the review: the run waits on them instead of reviewing it itself
  z.object({ id: z.string().min(1), state: z.literal('withdrawn'), problem: z.string().max(2000).default('') }),
]);

export const bridge = {
  start: call({ method: 'POST', path: '/api/t3/start', input: StartInput, output: z.object({ threadId: z.string() }) }),
  send: call({ method: 'POST', path: '/api/t3/send', input: Message, output: Sent }),
  respond: call({ method: 'POST', path: '/api/t3/respond', input: Message, output: Done }), // its open question box
  stop: call({ method: 'POST', path: '/api/t3/stop', input: Thread, output: Done }),
  archive: call({ method: 'POST', path: '/api/t3/archive', input: Thread, output: Done }),
  // a finished PR review: its chat's and its workers' worktrees are dropped in the background
  release: call({
    method: 'POST',
    path: '/api/t3/release',
    input: Thread,
    output: z.object({ releasing: z.string() }),
  }),
  // the chat's next turns run on the agent's default model, with the whole conversation
  escalate: call({ method: 'POST', path: '/api/t3/escalate', input: Thread, output: Done }),
  // what each tier runs on, on the agent's own provider (from T3's settings, manifest and live listing)
  models: call({ method: 'GET', path: '/api/t3/models', input: z.object({}), output: ModelsView }),
  // one read-only model call on the agent's own provider
  triage: call({
    method: 'POST',
    path: '/api/t3/triage',
    input: z.object({
      message: z.string().max(MAX_TRIAGE),
      model: z.preprocess(tierOfStored, z.enum(TIERS)).optional(), // the owner's triage tier when left out
      effort: Effort.optional(), // the model's own default when left out
    }),
    output: z.object({ text: z.string() }),
  }),
  // when the agent's model login was last written (a sign-in or a token refresh), epoch seconds; 0 when it has none.
  // A companion asks while a chat waits for sign-in, and says "continue" once it is newer than the failure.
  login: call({
    method: 'GET',
    path: '/api/t3/login',
    input: z.object({}),
    output: z.object({ changedAt: z.number() }),
  }),
  // the runs of this chat whose restart after a usage limit (the resumer's "continue") the owner cancelled: a companion
  // asks while a chat waits out the limit, and stops waiting once its run is among them
  restarts: call({
    method: 'POST',
    path: '/api/t3/restarts',
    input: Thread,
    output: z.object({ cancelled: z.array(z.string()) }),
  }),
  // Docket's pipeline hands a card's pull request to the companion to review as its GitHub App; the companion asks for
  // them on its poll and hands each back once
  handovers: call({
    method: 'GET',
    path: '/api/handovers',
    input: z.object({}),
    output: z.object({ items: z.array(Handover) }),
  }),
  // the companion started on one: the pipeline then waits for its answer instead of reviewing it itself; taken false:
  // the run no longer wants it (withdrawn or answered), so the companion does not review it
  take: call({
    method: 'POST',
    path: '/api/handovers/take',
    input: z.object({ id: z.string().min(1) }),
    output: Done.extend({ taken: z.boolean() }),
  }),
  handBack: call({ method: 'POST', path: '/api/handovers/done', input: HandBack, output: Done }),
} as const;

// Whether the agent answers at all (it is down while its container restarts).
export const health = call({
  method: 'GET',
  path: '/health',
  input: z.object({}),
  output: z.object({ ok: z.boolean() }),
});
