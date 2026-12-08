// The shapes of everything the companion keeps (state.ts saves them as JSON in companion.db's store): one strict Zod
// schema per record, so a record that doesn't fit (an unknown key, a state no machine names) stops the companion at
// start instead of misbehaving later. The states inside are named by their machines: machine.ts, ledger.ts, fsm.ts.
import { FILE_STATES, ITEM_KINDS, ITEM_STATES, PHASES, ROUTE_BY } from '@agentlab/core/companion-model';
import { z } from 'zod';
import { Plan } from '@agentlab/platform/review/triage';

export type { Json } from '@agentlab/platform/chat';

const Any = z.record(z.string(), z.unknown());

export const PARTY_KINDS = ['owner', 'colleague', 'errand'] as const;
export const HEADS = ['own', 'card', 'errand'] as const;
export const MODES = ['private', 'shared'] as const;
export const PLACES = ['thread', 'case', 't3'] as const; // where a turn's message was written
export const TURN_BY = ['owner', 'colleague', 'decision', 't3', 'system'] as const;
export const OUTCOMES = ['answered', 'asked', 'silent', 'nothing_to_do', 'failed', 'stopped'] as const;
export type PartyKind = (typeof PARTY_KINDS)[number];
export type Head = (typeof HEADS)[number];
export type Mode = (typeof MODES)[number];
export type Place = (typeof PLACES)[number];
export type TurnBy = (typeof TURN_BY)[number];
export type Outcome = (typeof OUTCOMES)[number];

const Phase = z.enum(PHASES);
const ItemKind = z.enum(ITEM_KINDS);
const ItemState = z.enum(ITEM_STATES);
const FileState = z.enum(FILE_STATES);

export const Party = z.strictObject({ kind: z.enum(PARTY_KINDS), user: z.string() });
export type Party = z.infer<typeof Party>;

// A thread in the owner's DM: its head message (ch, ts), and the head's text when the companion keeps it current.
export const DmThread = z.strictObject({ ch: z.string(), ts: z.string(), md: z.string().optional() });
export type DmThread = z.infer<typeof DmThread>;

export const Case = z.strictObject({
  head: z.enum(HEADS),
  mode: z.enum(MODES),
  copy: DmThread.nullable(), // the copy of the colleague's conversation; null for an errand
  private: DmThread, // the owner and the companion
});
export type Case = z.infer<typeof Case>;

export const Turn = z.strictObject({
  n: z.number().int().optional(),
  by: z.enum(TURN_BY).optional(),
  place: z.enum(PLACES).optional(),
  state: z.enum(['running', 'ended']).optional(),
  outcome: z.union([z.enum(OUTCOMES), z.literal('')]).optional(),
  at: z.number().optional(),
  ended: z.number().optional(),
});
export type Turn = z.infer<typeof Turn>;

// A thinking line: where it was posted (it is always edited there).
export const Line = z.strictObject({ ch: z.string(), ts: z.string(), since: z.number() });
export type Line = z.infer<typeof Line>;

export const Route = z.strictObject({ project: z.string(), by: z.enum(ROUTE_BY), why: z.string() });
export type Route = z.infer<typeof Route>;

// Who started a task and how; "for": who a run from the hub was for.
export const Audit = z.strictObject({
  by: z.string(),
  via: z.string(),
  approved_by: z.string().nullable(),
  for: z.string().nullable(),
  at: z.number(),
});
export type Audit = z.infer<typeof Audit>;

// why: a usage limit (T3's resumer carries on at the reset) or an expired sign-in (the companion carries on once the
// agent's login changes) or a review held over "Reviews at a time" (the companion says "continue" when a slot is free);
// told: when the companion last said "continue" to a sign-in or slot wait.
export const Pause = z.strictObject({
  at: z.number(),
  resumes_at: z.number().nullable(),
  run: z.string().nullable(),
  why: z.enum(['limit', 'signin', 'slot']).default('limit'),
  told: z.number().optional(),
  checked: z.number().optional(), // when the companion last looked whether a limit wait was cancelled or settled
});
export type Pause = z.infer<typeof Pause>;

export const Retry = z.strictObject({
  state: z.enum(['idle', 'waiting', 'sent']),
  count: z.number().int(),
  at: z.number(),
});
export type Retry = z.infer<typeof Retry>;

// A message that waited for the turn under way (cases.queue).
export const Queued = z.strictObject({
  by: z.string(),
  text: z.string(),
  files: z.array(Any).nullable(),
  ts: z.string(),
});
export type Queued = z.infer<typeof Queued>;

export const Card = z.strictObject({ ch: z.string(), ts: z.string() });
export type Card = z.infer<typeof Card>;

export const PollSpec = z.strictObject({
  question: z.string(),
  options: z.array(z.string()),
  closes: z.number(),
  multiple: z.boolean(),
});
export type PollSpec = z.infer<typeof PollSpec>;

const Spot2 = z.tuple([z.string(), z.string()]);

// A message, poll or edit the agent wants out, checked (posts.ts).
export const Post = z.strictObject({
  channel: z.string().optional(),
  to: z.array(z.string()).optional(),
  thread: z.string().optional(),
  text: z.string().optional(),
  poll: PollSpec.optional(),
  edit: z.string().optional(),
  where: z.string().optional(),
  msgs: z.array(Spot2).optional(),
});
export type Post = z.infer<typeof Post>;

// A file on a message: path once ready ('' when held); note: why it was held, failed or withheld.
export const Attachment = z.strictObject({ name: z.string(), path: z.string(), state: FileState, note: z.string() });
export type Attachment = z.infer<typeof Attachment>;

export const CopyRecord = z.strictObject({
  ts: z.string(),
  who: z.string(),
  copy: z.string(),
  state: z.enum(['copied', 'edited', 'deleted', 'failed']),
  sig: z.string(),
  files: z.array(Attachment),
  note: z.string(),
  seen: z.string().optional(),
  seen_at: z.number().optional(),
});
export type CopyRecord = z.infer<typeof CopyRecord>;

export const CaseSummary = z.strictObject({ text: z.string(), count: z.number().int(), at: z.number() });
export type CaseSummary = z.infer<typeof CaseSummary>;

export const Clearing = z.strictObject({
  ch: z.string(),
  heads: z.array(z.string()),
  done: z.number().int(),
  total: z.number().int(),
});
export type Clearing = z.infer<typeof Clearing>;

export const Mirror = z.strictObject({
  since: z.string(),
  latest: z.number(),
  copies: z.record(z.string(), CopyRecord),
  posted: z.array(z.number()).optional(),
  total: z.number().int().optional(),
  clearing: Clearing.optional(),
});
export type Mirror = z.infer<typeof Mirror>;

export const ItemData = z.strictObject({
  by: z.string().optional(),
  to: z.string().optional(),
  label: z.string().optional(),
  text: z.string().optional(),
  files: z.array(z.string()).optional(),
  private: z.boolean().optional(),
  first: z.boolean().optional(),
  ts: z.string().optional(),
  card: Card.optional(),
  ref: z.string().optional(),
  side: z.boolean().optional(),
  attachments: z.array(Attachment).optional(),
  after: z.literal('turn').optional(),
  action: z.string().optional(),
  md: z.string().optional(),
  post: Post.optional(),
  where: z.string().optional(),
  msgs: z.array(Spot2).nullable().optional(),
  reply: z.string().optional(),
  details: z.string().optional(),
  question: z.boolean().optional(),
  poll: Any.optional(),
  raw_to: z.union([Any, z.array(z.string()), z.string()]).optional(),
  change: Any.optional(),
  note: z.string().optional(),
});
export type ItemData = z.infer<typeof ItemData>;

export const Item = ItemData.extend({
  id: z.string(),
  kind: ItemKind,
  state: ItemState,
  at: z.number(),
  updated: z.number(),
  history: z.array(z.tuple([ItemState, z.number(), z.string()])),
});
export type Item = z.infer<typeof Item>;

export const Counts = z.strictObject({
  findings: z.number().int(),
  blocking: z.number().int(),
  open: z.number().int(),
  open_blocking: z.number().int(),
  qa: z.string(),
});

const ShownFinding = z.strictObject({
  title: z.string(),
  severity: z.string(),
  lane: z.string(),
  path: z.string(),
  line: z.number().int().nullable(),
  start_line: z.number().int().nullable(),
  body: z.string(),
  link: z.string(),
  excerpt: z.string().optional(),
});
const Detail = z.strictObject({
  findings: z.array(ShownFinding),
  qa: z.strictObject({ verdict: z.string(), text: z.string(), url: z.string() }),
  review_url: z.string(),
});

// The pull request a review task runs, and what it published.
export const Review = z.strictObject({
  id: z.string().optional(),
  repo: z.string().optional(),
  number: z.number().int().optional(),
  url: z.string().optional(),
  head: z.string().optional(),
  installation: z.number().int().optional(),
  rereview: z.string().optional(),
  author: z.string().optional(),
  title: z.string().optional(),
  asked_by: z.array(z.string()).optional(),
  published: z.string().optional(),
  summary: z.string().optional(),
  plan: Plan.optional(), // the triage's choice of models and lanes; none when the review ran as it always did
  counts: Counts.optional(),
  detail: Detail.optional(),
});
export type Review = z.infer<typeof Review>;

// One task: a T3 chat followed from a chat thread (state.newTask).
export const Task = z.strictObject({
  thread: z.string(),
  title: z.string(),
  route: Route,
  channel: z.string(),
  thread_ts: z.string(),
  outbox: z.string(),
  trigger_ts: z.string(),
  line: Line.nullable(),
  start: z.string(),
  burst_start: z.string(),
  seen: z.string(),
  step_from: z.string(),
  asked: z.array(z.string()),
  prs: z.array(z.string()),
  workers_said: z.number().int(),
  last_status: z.string(),
  last_status_at: z.number(),
  quiet_since: z.number(),
  options: z.record(z.string(), z.string()),
  key: z.string().optional(),
  moved: z.boolean().optional(), // continued in the asker's private chat (tasks.moveToPrivate): its key is the guest one
  audit: Audit.optional(),
  party: Party.optional(),
  case: Case.optional(),
  turn: Turn.optional(),
  phase: Phase.optional(),
  phases: z.array(z.tuple([Phase, z.number()])).optional(),
  items: z.array(Item).optional(),
  items_rev: z.number().int().optional(),
  question: z.boolean().optional(),
  paused: Pause.optional(),
  retry: Retry.optional(),
  review: Review.optional(),
  preview: z.boolean().optional(),
  seen_ts: z.string().optional(),
  latest: z.string().optional(),
  ended: z.string().optional(),
  closed: z.string().optional(),
  poll: z.string().optional(),
  queue: z.array(Queued).optional(),
  down_since: z.number().optional(),
  source: z.string().optional(),
  source_ch: z.string().optional(),
  source_im: z.boolean().optional(),
  source_thread: z.string().nullable().optional(),
  mirror: Mirror.optional(),
  owner_dm: z.string().optional(), // a group task's own thread in the owner's private chat (cases.ownerDm)
  summary: CaseSummary.optional(),
  headline: z.string().optional(),
  model: z.enum(['standard', 'default']).optional(),
  escalated: z.string().optional(),
  // who stopped its last turn: agentlab (the owner's Stop on the hub, a held review: no restart's cut) or the person in
  // T3; cleared by the next turn
  stop_cause: z.enum(['agentlab', 'person']).optional(),
  pause_closed: z.string().optional(), // why its last usage-limit wait ended cancelled: restart cancelled or settled
});
export type Task = z.infer<typeof Task>;

export const Poll = z.strictObject({
  id: z.string(),
  channel: z.string(),
  text: z.string(),
  question: z.string(),
  options: z.array(z.string()),
  closes: z.number(),
  multiple: z.boolean().optional(),
  votes: z.record(z.string(), z.array(z.number().int())),
  state: z.enum(['open', 'closed']),
  task: z.string(),
  ts: z.string(),
  closed: z.number().optional(),
  added_by: z.record(z.string(), z.string()).optional(),
});
export type Poll = z.infer<typeof Poll>;

export const Posted = z.strictObject({ channel: z.string(), ts: z.string().nullable(), files: z.boolean().optional() });

export const Draft = z.strictObject({
  status: z.enum(['pending', 'posted', 'revising', 'editing', 'discarded']).optional(),
  revision: z.number().int().optional(),
  dm: z.string().optional(),
  thread: z.string().nullable().optional(),
  buttons: z.string().nullable().optional(),
  mtime: z.number().optional(),
  posted: Posted.optional(),
});
export type Draft = z.infer<typeof Draft>;

// An ask in the requests channel waiting on the owner (inbox.ts).
export const Ask = z.strictObject({
  ch: z.string().optional(),
  ts: z.string().optional(),
  user: z.string().optional(),
  name: z.string().optional(),
  text: z.string().optional(),
  card: z.string().optional(),
  dm: z.string().optional(),
  status: z.enum(['pending', 'approved', 'declined']).optional(),
  ack: z.string().nullable().optional(),
});
export type Ask = z.infer<typeof Ask>;

export const Spot = z.strictObject({ channel: z.string(), ts: z.string() });
export type Spot = z.infer<typeof Spot>;

const ReviewStateZ = z.enum([
  'queued',
  'reviewing',
  'waiting',
  'paused',
  'asked',
  'approved',
  'changes',
  'failed',
  'stopped',
]);

// A colleague following a review: their thread, the status message kept current there.
export const Asker = z.strictObject({
  channel: z.string(),
  thread: z.string(),
  user: z.string(),
  name: z.string(),
  ts: z.string(),
  msg: z.string().nullable(),
  md: z.string(),
  shown: z.string(),
  told: ReviewStateZ.optional(),
});
export type Asker = z.infer<typeof Asker>;

// A pull request in the review batch; "for": the colleagues following it. Its job (queued, retrying, failed) is the
// review job with id `job`.
export const ReviewEntry = z.strictObject({
  id: z.string().optional(),
  url: z.string().optional(),
  title: z.string().optional(),
  state: ReviewStateZ.optional(),
  asked: Spot.optional(),
  for: z.array(Asker).optional(),
  task: z.string().optional(),
  rereview: z.string().optional(),
  began: z.number().optional(),
  detail: z.string().optional(),
  link: z.string().optional(),
  ended: z.number().optional(),
  paused: z.number().optional(),
  signin: z.boolean().optional(), // paused until the agent's model sign-in works again
  counts: Counts.optional(),
  nudged: z.boolean().optional(),
  job: z.string().optional(),
});
export type ReviewEntry = z.infer<typeof ReviewEntry>;

// Someone asking the owner, collected from Slack (requests.ts).
export const Request = z.strictObject({
  ch: z.string(),
  ts: z.string(),
  thread_ts: z.string().nullable(),
  user: z.string(),
  im: z.boolean(),
  texts: z.array(z.string()),
  files: z.array(Any),
  tagged: z.boolean().optional(),
  last: z.number().optional(),
});
export type Request = z.infer<typeof Request>;

export const ReviewBatch = z.strictObject({
  channel: z.string().optional(),
  thread: z.string().nullable().optional(),
  card: z.string().nullable().optional(),
  prs: z.array(ReviewEntry).optional(),
  limit_told: z.boolean().optional(),
  limit_msg: z.string().optional(), // the "paused for the usage limit" message, until it says cancelled

  signin_told: z.boolean().optional(),
});
export type ReviewBatch = z.infer<typeof ReviewBatch>;

// Where a review was asked for, and by whom (by: a colleague; none: the owner).
export const Origin = z.strictObject({
  channel: z.string(),
  thread_ts: z.string(),
  trigger_ts: z.string(),
  via: z.string(),
  by: z.string().optional(),
  approved_by: z.string().optional(),
});
export type Origin = z.infer<typeof Origin>;

export const ReviewStack = z.strictObject({
  id: z.string(),
  repo: z.string(),
  number: z.number().int(),
  state: z.enum(['reviewing', 'done', 'stopped']),
  origin: Origin.nullable(),
  current: z.string().nullable(),
  seen: z.array(z.number().int()),
  size: z.number().int(),
  started: z.string(),
});
export type ReviewStack = z.infer<typeof ReviewStack>;

const GithubUser = z.strictObject({ login: z.string(), avatar: z.string() });
const LabelZ = z.strictObject({ name: z.string(), color: z.string() });
export const OpenPullZ = z.strictObject({
  id: z.string(),
  repo: z.string(),
  number: z.number().int(),
  title: z.string(),
  url: z.string(),
  draft: z.boolean(),
  author: z.string(),
  avatar: z.string(),
  labels: z.array(LabelZ),
  additions: z.number().int(),
  deletions: z.number().int(),
  created: z.string(),
  updated: z.string(),
  head: z.string(),
  ci: z.enum(['passing', 'failing', 'running', '']),
});

export const Invite = z.strictObject({
  ch: z.string(),
  thread_ts: z.string().nullable(),
  ts: z.string(),
  text: z.string(),
  at: z.number(),
});
export type Invite = z.infer<typeof Invite>;

// Everything state.ts keeps: tasks by key, the rest one record per key. The Python companion's review_queue is not
// here: its entries became review jobs on the first start (migrate.ts).
export const State = z.strictObject({
  tasks: z.record(z.string(), Task),
  polls: z.record(z.string(), Poll),
  drafts: z.record(z.string(), Draft),
  refused: z.array(z.string()),
  inbox: z.record(z.string(), Ask).optional(),
  review_batch: ReviewBatch.nullable().optional(),
  review_ended: z.array(ReviewBatch).optional(), // batches that ended lately: a review continued in T3 updates its card
  review_reruns: z.array(ReviewEntry).optional(),
  review_stacks: z.array(ReviewStack).optional(),
  pulls: z.array(OpenPullZ).optional(),
  github_people: z.strictObject({ at: z.number(), list: z.array(GithubUser) }).optional(),
  github_repos: z.strictObject({ at: z.number(), list: z.array(z.string()) }).optional(),
  authors_told: z.record(z.string(), z.string()).optional(),
  awaiting_invite: z.record(z.string(), Invite).optional(),
  evidence_pruned: z.number().optional(),
  _invite_check: z.number().optional(),
  _drafts_retry: z.number().optional(),
  pending_requests: z.record(z.string(), Request).optional(),
});
export type State = z.infer<typeof State>;

// --- the chat seam: what the transports hand the core, not kept in State (@agentlab/platform/chat) ---------------
export type { Action, Button, Message, Style, ThreadMessage } from '@agentlab/platform/chat';
