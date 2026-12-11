// The shapes of a pull request review the companion keeps (the reviews feature's; the tasks' state holds them): the
// review a task runs, the batch of reviews asked for together and its stacks, and who follows each. One strict Zod schema
// per record, like the tasks' (../../tasks/utils/shapes.ts).
import { Plan } from '@agentlab/platform/review/triage';
import { z } from 'zod';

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
export const Detail = z.strictObject({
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
  by_owner: z.boolean().optional(), // the owner asked for it or approved it: the Reviews switch never turns it down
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

export const GithubUser = z.strictObject({ login: z.string(), avatar: z.string() });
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
