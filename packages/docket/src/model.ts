// What Docket's words mean wherever they are used: the Docket service (which stores them), an agent (which works
// issues and runs the pipeline) and the hub (which shows them).
import { z } from 'zod';

// team: shared with the members it lists; private: one person's own (admins see its counts, never its contents)
export const BOARD_KINDS = ['team', 'private'] as const;
export const BoardKind = z.enum(BOARD_KINDS);
export type BoardKind = z.infer<typeof BoardKind>;

// owner: members, settings, Linear, deleting; member: edits issues; viewer: reads and comments
export const BOARD_ROLES = ['owner', 'member', 'viewer'] as const;
export const BoardRole = z.enum(BOARD_ROLES);
export type BoardRole = z.infer<typeof BoardRole>;

export function roleAtLeast(role: BoardRole | undefined, needed: BoardRole): boolean {
  return role !== undefined && BOARD_ROLES.indexOf(role) <= BOARD_ROLES.indexOf(needed);
}

// Every status of a board plays one of these roles; the pipeline moves issues by role, never by a status's name.
export const STATUS_ROLES = ['backlog', 'ready', 'working', 'review', 'done', 'canceled'] as const;
export const StatusRole = z.enum(STATUS_ROLES);
export type StatusRole = z.infer<typeof StatusRole>;

// A status's type, as Linear's workflow states have them; a role sits on a status of its type.
export const STATUS_TYPES = ['backlog', 'unstarted', 'started', 'completed', 'canceled'] as const;
export const StatusType = z.enum(STATUS_TYPES);
export type StatusType = z.infer<typeof StatusType>;
export const ROLE_TYPE: Record<StatusRole, StatusType> = {
  backlog: 'backlog',
  ready: 'unstarted',
  working: 'started',
  review: 'started',
  done: 'completed',
  canceled: 'canceled',
};

// A status of one of these types closes its issue (done or canceled): agents never start it.
export function isClosedType(type: string | undefined): boolean {
  return type === 'completed' || type === 'canceled';
}

export const PRIORITIES = [0, 1, 2, 3, 4] as const; // Linear's: 0 none, 1 urgent, 2 high, 3 medium, 4 low
export const Priority = z.literal(PRIORITIES);
export type Priority = z.infer<typeof Priority>;
// The estimate scales Linear offers (t-shirt sizes are kept as 1, 2, 3, 5, 8, as Linear does).
export const ESTIMATES = {
  off: [],
  linear: [1, 2, 3, 4, 5],
  fibonacci: [1, 2, 3, 5, 8],
  exponential: [1, 2, 4, 8, 16],
  tshirt: [1, 2, 3, 5, 8],
} as const satisfies Record<string, readonly number[]>;
export const EstimateScale = z.enum(Object.keys(ESTIMATES) as [keyof typeof ESTIMATES, ...(keyof typeof ESTIMATES)[]]);
export type EstimateScale = z.infer<typeof EstimateScale>;

// Kept on the issue that blocks, or that is the duplicate; shown both ways.
export const RELATIONS = ['blocks', 'related', 'duplicate'] as const;
export const Relation = z.enum(RELATIONS);
export const REACTIONS = ['👍', '👎', '❤️', '🎉', '😄', '😕', '👀', '🚀'] as const;

// The Docket MCP server's grants; a person turns them on per companion and for their agent's own chats, and each turns
// on the MCP tools named after Linear's (apps/docket/src/mcp/tools.ts). Merging, archiving, deleting and stopping are
// never tools.
export const READ_TOOLS = ['search_issues', 'get_issue', 'board_info'] as const;
export const TOOLS = [
  ...READ_TOOLS,
  'create_issue',
  'update_issue',
  'move_issue',
  'comment',
  'react',
  'link_issues',
  'create_sub_issue',
  'start_work',
] as const;
export const Tool = z.enum(TOOLS);
export type Tool = z.infer<typeof Tool>;

// A pipeline run's stages and the moves between them. blocked: the agent asked its owner something; stopping: the
// owner (or a move out of the status) asked it to stop, and its chats are being stopped; stopped: T3 was seen to
// settle them; failed: it could not go on. A resumed run goes from queued straight to where its last one got to.
const SIDE = ['blocked', 'stopping', 'failed'] as const;
export const STAGES = {
  queued: ['planning', 'plan_ok', 'working', 'pr_open', 'stopping', 'failed'],
  planning: ['plan_ok', 'working', ...SIDE],
  plan_ok: ['working', 'planning', 'stopping', 'failed'],
  working: ['pr_open', ...SIDE],
  pr_open: ['reviewing', 'stopping', 'failed'],
  reviewing: ['fixing', 'merge_ok', ...SIDE],
  fixing: ['reviewing', ...SIDE],
  merge_ok: ['merging', 'merged', 'fixing', 'stopping', 'failed'],
  merging: ['merged', 'merge_ok', 'failed'],
  merged: [],
  blocked: ['planning', 'working', 'reviewing', 'fixing', 'stopping', 'failed'],
  stopping: ['stopped', 'queued'],
  stopped: ['queued'],
  failed: ['queued'],
} as const satisfies Record<string, readonly string[]>;
export type Stage = keyof typeof STAGES;
export const Stage = z.enum(Object.keys(STAGES) as [Stage, ...Stage[]]);

export function canMove(from: Stage, to: Stage): boolean {
  return (STAGES[from] as readonly string[]).includes(to);
}

// A stopping or failed run is over for Docket, but its T3 chats may still be going. requesting: a stop must be sent to
// T3; confirming: it was sent, and the agent reads T3 until it sees the chats' runs settled; halted: it saw them
// settled (a stopping run is stopped then); stuck: HALT_TRIES stops did not settle them (its owner stops them in T3).
export const HALTS = {
  requesting: ['confirming', 'halted', 'stuck'],
  confirming: ['requesting', 'halted', 'stuck'],
  halted: [],
  stuck: [],
} as const satisfies Record<string, readonly string[]>;
export type Halt = keyof typeof HALTS;
// A halt as Docket answers it: an answer's schema is encoded, which a preprocess cannot be
export const HaltShown = z.enum(Object.keys(HALTS) as [Halt, ...Halt[]]);
// halting: the one state before requesting and confirming, saved by agents and Docket before them
export const Halt = z.preprocess((s) => (s === 'halting' ? 'requesting' : s), HaltShown);
export const HALT_TRIES = 3; // stops sent to T3 before the run is stuck
export const HALT_CHECK_MS = [5_000, 10_000, 20_000, 40_000] as const; // after a stop, T3 is read after each in turn
export const HALT_CHECKS = HALT_CHECK_MS.length; // reads of T3 after a stop before another is sent

// Whether a run's halt may go from `from` (null: none known yet) to `to`; the same one again is a report sent again,
// and halted or stuck never leave.
export function canHalt(from: Halt | null, to: Halt): boolean {
  return from === null || from === to || (HALTS[from] as readonly string[]).includes(to);
}

// The stages a run works in a T3 chat; one whose chat shows no activity for STALL_S is stuck there until its owner
// nudges or stops it.
export const CHAT_STAGES: readonly Stage[] = ['planning', 'working', 'reviewing', 'fixing'];
export const STALL_S = 2 * 3600;

// A run in one of these is still going (a stopping, stopped, failed or merged one is over).
export const RUNNING: readonly Stage[] = [
  'queued',
  'planning',
  'plan_ok',
  'working',
  'pr_open',
  'reviewing',
  'fixing',
  'merge_ok',
  'merging',
  'blocked',
];

// Why a queued run has not started: usage, every pooled account is at its limit until `until` (epoch ms, 0: not
// known); slot, its agent's steps are all busy and `ahead` runs wait before it; agent, Docket can't reach its agent.
export const WAITS = ['usage', 'slot', 'agent'] as const;
export const RunWait = z.object({ why: z.enum(WAITS), until: z.number(), ahead: z.number().int() });
export type RunWait = z.infer<typeof RunWait>;
// A queued run nothing holds for this long (or that its usage limit's reset passed this long ago) is stuck.
export const QUEUED_STUCK_MS = 5 * 60_000;

// Whether a queued run is stuck at `now`: nothing its agent or Docket can name holds it, and it hasn't moved for
// QUEUED_STUCK_MS. A slot or an unreachable agent is a wait that can last; a usage limit lasts until its reset.
export function stuckQueued(
  run: { stage: Stage; wait: RunWait | null; updated: number } | undefined,
  now: number,
): boolean {
  const at = stuckAt(run);
  return at !== null && now >= at;
}

// When a queued run turns stuck if nothing changes it (null: it doesn't, by time alone).
export function stuckAt(run: { stage: Stage; wait: RunWait | null; updated: number } | undefined): number | null {
  if (run?.stage !== 'queued') return null;
  const wait = run.wait;
  if (!wait) return run.updated + QUEUED_STUCK_MS;
  if (wait.why !== 'usage' || wait.until <= 0) return null;
  return Math.max(run.updated, wait.until) + QUEUED_STUCK_MS;
}

// What a failed or stopped run's owner can take it back to: its agent keeps a chat holding the issue's plan, one the
// owner has not OK'd yet (plan: back to the plan), has (approved: back to work), or whose work was handed over whole
// with its PR still open (review: review again); '' : nothing to go back to.
export const Resumable = z.enum(['', 'plan', 'approved', 'review']);
export type Resumable = z.infer<typeof Resumable>;
export const RESUME_WORDS: Record<Exclude<Resumable, ''>, string> = {
  plan: 'back to the plan',
  approved: 'back to work',
  review: 'review again',
};

// Why a run in a chat stage is stuck there, waiting on its owner: quiet, its chat showed no activity for STALL_S;
// owner, they stopped the chat in T3 (final until they act); refused, T3 would not take what the run owes the chat;
// restart, T3 cut its turns more often than CONTINUES; gone, the chat was archived or deleted in T3.
export const HOLDS = ['quiet', 'owner', 'refused', 'restart', 'gone'] as const;
export type Hold = (typeof HOLDS)[number];

// The status role a stage puts its issue in (blocked, stopping, stopped and failed leave it where it is).
export const ROLE_OF_STAGE: Partial<Record<Stage, StatusRole>> = {
  queued: 'working',
  planning: 'working',
  plan_ok: 'working',
  working: 'working',
  pr_open: 'review',
  reviewing: 'review',
  fixing: 'review',
  merge_ok: 'review',
  merging: 'review',
  merged: 'done',
};

// What a run asks its agent's owner before it goes on; question: a blocked run's question, answered in words;
// stalled: its chat showed no activity for STALL_S (yes: Nudge, a short "continue" into the chat; no: Stop the run).
export const ASKS = ['plan', 'merge', 'start', 'stop', 'question', 'stalled'] as const;
export const Ask = z.enum(ASKS);
export type Ask = z.infer<typeof Ask>;
export const UNDO_MS = 6000; // a merge's yes waits this long for an Undo

export const AGENT_ID = /^[a-z][a-z0-9-]{0,30}$/;
export const HANDLE = /^[a-z][a-z0-9_-]{1,29}$/;
export const IDENTIFIER = /^[A-Z][A-Z0-9]{0,9}-\d{1,7}$/; // ENG-12: a board's key and the issue's number

// An identifier as typed (eng-12 or ENG-12) -> its board key and number; undefined when it is not one.
export function identifierOf(text: string): { key: string; number: number } | undefined {
  const upper = text.trim().toUpperCase();
  if (!IDENTIFIER.test(upper)) return undefined;
  const [key = '', number = ''] = upper.split('-');
  return { key, number: Number(number) };
}

const Email = z.string().trim().toLowerCase().pipe(z.email());
const AgentId = z.string().regex(AGENT_ID);
const Handle = z.string().regex(HANDLE);

// Who did something: a person (from the gate's proof, through the hub) or an agent (from its link, which the Docket
// service opened itself), the latter optionally in one of its companions' roles.
export const Actor = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('person'), email: Email }),
  z.object({ kind: z.literal('agent'), agent: AgentId, companion: Handle.optional() }),
]);
export type Actor = z.infer<typeof Actor>;

// Who an issue is for: a person, or a person's agent (optionally working it in a companion's role).
export const Assignee = Actor;
export type Assignee = Actor;

// One string per actor, for keys and comparisons: person:<email>, agent:<id>, agent:<id>/<companion>.
export function actorKey(actor: Actor): string {
  if (actor.kind === 'person') return `person:${actor.email}`;
  return actor.companion ? `agent:${actor.agent}/${actor.companion}` : `agent:${actor.agent}`;
}

// A word character as Python's re has it (any script's letters and digits), so é@x is no mention and @sára is whole.
const MENTION = /(?<![\p{L}\p{M}\p{N}_@/.])@([A-Za-z][\p{L}\p{M}\p{N}_.-]{0,40})/gu;

// The handles a text mentions, lowercased, each once, in order (a sentence's full stop is not part of one).
export function handlesIn(text: string): string[] {
  const seen = new Set<string>();
  for (const m of text.matchAll(MENTION)) {
    const handle = (m[1] ?? '').replace(/\.+$/, '').toLowerCase();
    if (handle) seen.add(handle);
  }
  return [...seen];
}
