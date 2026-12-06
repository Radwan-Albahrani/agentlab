// PR watch: the owner tags their companion (or T3, or the hub) to watch a PR through its release; the agent maps the
// PR's log and error footprint once, then watches with model-free monitors and wakes its model only on a hit. The
// agent's Accounts app owns every watch; companions start them (bridge, their own key) and carry their notices; the hub
// shows them (owner routes, the Accounts key). States are the machines' (apps/accounts/src/watch/*-machine.ts): the hub
// and the notices read them, never infer them.
import { z } from 'zod';
import { call, Done } from './rpc.ts';

export const WATCH_STATES = [
  'mapping',
  'validating',
  'armed',
  'waiting_release',
  'watching',
  'hit',
  'fixing',
  'paused_rollback',
  'needs_you',
  'done',
  'stopped',
  'expired',
] as const;
export type WatchState = (typeof WATCH_STATES)[number];

export const NEEDS = ['signin', 'connect', 'confirm_setup', 'no_signal', 'error'] as const;
export type NeedKind = (typeof NEEDS)[number];

export const MONITOR_STATES = ['proposed', 'validating', 'armed', 'quiet', 'firing', 'disabled'] as const;
export type MonitorState = (typeof MONITOR_STATES)[number];

export const SIGNIN_STATES = ['not_connected', 'ok', 'refreshing', 'expired', 'needs_signin'] as const;
export type SigninState = (typeof SIGNIN_STATES)[number];

export const FIX_STATES = [
  'triage',
  'drafting',
  'pr_open',
  'reviewed',
  'waiting_owner',
  'merging',
  'merged',
  'dismissed',
  'declined',
  'failed',
] as const;
export type FixState = (typeof FIX_STATES)[number];

export const MIN_HOURS = 1;
export const MAX_HOURS = 24;

const Repo = z.string().regex(/^[\w.-]+\/[\w.-]+$/);

// Where a watch was asked for: its notices go there (an answer stays where it was asked).
export const Called = z.object({
  companion: z.string().min(1), // the companion bot's container name
  app: z.string().min(1), // its chat app
  channel: z.string().min(1),
  thread: z.string().nullable(),
});
export type Called = z.infer<typeof Called>;

export const WatchLog = z.object({ at: z.number(), by: z.string(), what: z.string() });
export type WatchLog = z.infer<typeof WatchLog>;

export const NOTICE_KINDS = ['started', 'severe', 'hit', 'fix', 'needs', 'summary'] as const;
export type NoticeKind = (typeof NOTICE_KINDS)[number];

// A notice's buttons: what the owner may decide from a chat app (anything else is the hub's).
export const BUTTON_ACTIONS = ['merge', 'decline', 'confirm', 'stop'] as const;
export const NoticeButton = z.object({
  action: z.enum(BUTTON_ACTIONS),
  label: z.string(),
  hit: z.string().default(''), // a fix's hit, for merge and decline
});
export type NoticeButton = z.infer<typeof NoticeButton>;

// Short text with links only: the error's title, counts against the usual and links; never log lines or payloads.
export const Notice = z.object({
  id: z.string(),
  watch: z.string(),
  kind: z.enum(NOTICE_KINDS),
  text: z.string(),
  called: Called.nullable(),
  buttons: z.array(NoticeButton),
});
export type Notice = z.infer<typeof Notice>;

export const StartInput = z.object({
  pr: z.string().min(1).max(300), // a PR link, or owner/repo#123
  hours: z.number().min(MIN_HOURS).max(MAX_HOURS).optional(), // the repository's setting, else 4
  called: Called.optional(),
  by: z.string().max(120).default(''),
});

export const Started = z.object({
  id: z.string(),
  repo: Repo,
  number: z.number().int(),
  hours: z.number(),
  again: z.boolean(), // a watch of this PR was already going: that one
});

export const ActInput = z.discriminatedUnion('action', [
  z.object({ id: z.string(), action: z.literal('stop'), by: z.string().default('') }),
  z.object({
    id: z.string(),
    action: z.literal('extend'),
    hours: z.number().min(0.5).max(MAX_HOURS),
    by: z.string().default(''),
  }),
  z.object({ id: z.string(), action: z.literal('check'), by: z.string().default('') }),
  z.object({ id: z.string(), action: z.literal('confirm'), by: z.string().default('') }),
  z.object({
    id: z.string(),
    action: z.literal('answer'),
    text: z.string().min(1).max(2000),
    by: z.string().default(''),
  }),
  z.object({ id: z.string(), action: z.literal('retry'), by: z.string().default('') }),
  z.object({ id: z.string(), action: z.literal('mute'), monitor: z.string(), by: z.string().default('') }),
  z.object({ id: z.string(), action: z.literal('unmute'), monitor: z.string(), by: z.string().default('') }),
  z.object({ id: z.string(), action: z.literal('merge'), hit: z.string(), by: z.string().default('') }),
  z.object({ id: z.string(), action: z.literal('decline'), hit: z.string(), by: z.string().default('') }),
]);
export type ActInput = z.infer<typeof ActInput>;

export const Point = z.object({
  to: z.number(),
  value: z.number(),
  usual: z.number(),
  verdict: z.enum(['quiet', 'fired', 'missed']),
});

export const MonitorView = z.object({
  id: z.string(),
  title: z.string(),
  why: z.string(),
  server: z.string(),
  state: z.enum(MONITOR_STATES),
  note: z.string(), // why it is disabled, or why the last tick missed
  maybeNotThisPr: z.boolean(),
  op: z.enum(['count', 'sum', 'value']), // what its number is: events counted, a sum over them, or a value (a p95)
  points: z.array(Point), // the last 48 ticks
});
export type MonitorView = z.infer<typeof MonitorView>;

export const FixPr = z.object({ repo: Repo, number: z.number().int(), url: z.string() });

export const HitView = z.object({
  id: z.string(),
  monitor: z.string(),
  title: z.string(),
  value: z.number(),
  usual: z.number(),
  minutes: z.number(),
  total: z.number(),
  severe: z.boolean(),
  link: z.string(),
  first: z.number(),
  last: z.number(),
  fix: z
    .object({
      state: z.enum(FIX_STATES),
      summary: z.string(),
      pr: FixPr.nullable(),
      review: z.enum(['', 'approve', 'changes', 'none']),
      reviewUrl: z.string(),
      why: z.string(),
    })
    .nullable(),
});
export type HitView = z.infer<typeof HitView>;

export const WatchView = z.object({
  id: z.string(),
  repo: Repo,
  number: z.number().int(),
  title: z.string(),
  url: z.string(),
  by: z.string(),
  app: z.string(), // the chat app it was asked from, '' for T3 or the hub
  state: z.enum(WATCH_STATES),
  need: z.object({ kind: z.enum(NEEDS), server: z.string(), detail: z.string() }).nullable(),
  hours: z.number(),
  created: z.number(),
  releasedAt: z.number(),
  endsAt: z.number(),
  rollbackAt: z.number(),
  why: z.string(), // why it is done, stopped or expired
  thread: z.string(), // its T3 chat
  release: z.string(), // how its release is detected, in words
  proposal: z.string(), // a new repository's setup to confirm, in words
  monitors: z.array(MonitorView),
  hits: z.array(HitView),
  signins: z.array(z.object({ server: z.string(), state: z.enum(SIGNIN_STATES), why: z.string() })),
  next: z.object({ tick: z.number().nullable(), release: z.number().nullable() }), // its jobs' next runs, epoch s
  lastTick: z.number(),
  budget: z.object({
    wakes: z.number(),
    maxWakes: z.number(),
    fixes: z.number(),
    maxFixes: z.number(),
    reported: z.number(),
  }),
  noSignal: z.array(z.string()),
  summary: z.string(),
  log: z.array(WatchLog),
});
export type WatchView = z.infer<typeof WatchView>;

// What a companion asks (the bridge, its own key): a watch started for the owner, the notices waiting for it, and the
// owner's button presses it relays.
export const watchBridge = {
  start: call({ method: 'POST', path: '/api/watch/start', input: StartInput, output: Started }),
  notices: call({
    method: 'GET',
    path: '/api/watch/notices',
    input: z.object({}),
    output: z.object({ items: z.array(Notice) }),
  }),
  taken: call({ method: 'POST', path: '/api/watch/notices/taken', input: z.object({ id: z.string() }), output: Done }),
  act: call({ method: 'POST', path: '/api/watch/act', input: ActInput, output: z.object({ message: z.string() }) }),
} as const;

// What the hub and the agent's `watch` command ask (the Accounts key).
export const watchOwner = {
  list: call({
    method: 'GET',
    path: '/api/watches',
    input: z.object({}),
    output: z.object({ watches: z.array(WatchView), connectors: z.array(z.string()) }),
  }),
  start: call({ method: 'POST', path: '/api/watches/start', input: StartInput, output: Started }),
  act: call({ method: 'POST', path: '/api/watches/act', input: ActInput, output: z.object({ message: z.string() }) }),
} as const;
