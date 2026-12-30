// A companion's words that cross its boundary: the states and kinds companion.db stores (@agentlab/platform/companion's tables) and
// the hub's pages show.

// A task's phase (the task machine's, apps/companion src/machine.ts)
export const PHASES = [
  'working',
  'waiting_owner',
  'waiting_answer',
  'paused',
  'answered',
  'nothing_to_do',
  'stopped',
  'failed',
] as const;
export type Phase = (typeof PHASES)[number];
// Why a task's chat started in its project
export const ROUTE_BY = [
  'repo',
  'named',
  'person',
  'channel',
  'thread',
  'topic',
  'default',
  'checkout',
  'earlier',
] as const;
export type RouteBy = (typeof ROUTE_BY)[number];
export const ITEM_KINDS = [
  'in',
  'final',
  'message',
  'edit',
  'approval',
  'credential',
  'poll_change',
  'review',
] as const;
export type ItemKind = (typeof ITEM_KINDS)[number];
export const ITEM_STATES = [
  'received',
  'awaiting_owner',
  'approved',
  'sent',
  'silent',
  'applied',
  'refused',
  'rejected',
  'replaced',
  'withdrawn',
  'failed',
  'dry_run',
  'lost',
] as const;
export type ItemState = (typeof ITEM_STATES)[number];
export const FILE_STATES = ['ready', 'held', 'sent', 'failed', 'withheld'] as const;
export type FileState = (typeof FILE_STATES)[number];
// What a task's card says it waits on the owner for (signin: paused until the agent is signed in again)
export const WAITING_KINDS = ['approval', 'send', 'post', 'login', 'answer', 'signin'] as const;
export type WaitingKind = (typeof WAITING_KINDS)[number];
// What the owner decides: an errand's change, a reply, a post or an edit of one, a login, a requests-channel ask, a draft
export const DECISION_KINDS = ['approval', 'reply', 'post', 'edit', 'login', 'request', 'draft'] as const;
export type DecisionKind = (typeof DECISION_KINDS)[number];
// waiting on the owner; deciding: the hub answered and the companion acts on it; stale: it was no longer waiting
export const DECISION_STATES = ['waiting', 'deciding', 'approved', 'declined', 'stale', 'failed'] as const;
export type DecisionState = (typeof DECISION_STATES)[number];
