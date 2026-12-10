// The mentions feature: a companion @mentioned on a Docket issue. In the agent (Accounts) it runs as a T3 chat in its role
// (runs.db's mentions), driven by its machine. In Docket it is the mention as its agent reports it (mention_runs, a
// projection of those) and the ask that starts it.
import { Layer } from 'effect';
import { MentionsService } from './service.ts';
import { MentionsViewService } from './view.service.ts';

// The agent's: what it needs from the process is the database (runs.db) and the MentionHost.
export const MentionsLayer = MentionsService.layer;

// Docket's: the database (docket.db), the Docket base, Outside, and the services of boards, issues and comments.
export const MentionViewLayer = Layer.mergeAll(MentionsViewService.layer);

export { MentionHostUnreachable, MentionNotFound, MentionRefused } from './errors.ts';
export {
  freshMention,
  MENTION_STATES,
  mentionMachine,
  mentionState,
  moveMention,
  reportOf,
  restoreMention,
  type MentionContext,
  type MentionEvent,
  type MentionSnapshot,
  type MentionState,
} from './machine.ts';
export { MentionsRepository } from './repository.ts';
export { mentions, type MentionRow } from './schema.ts';
export { MentionsService } from './service.ts';
export { mentionRun } from './utils/defs.ts';
export { MentionHost } from './utils/host.ts';
export { stopChatOn } from './utils/stop.ts';
export { GIVE_UP_S, handoff, MAX_CHATS } from './utils/run.ts';
export type {
  Checkpoint,
  Mention,
  MentionCall,
  MentionFailure,
  MentionHostApi,
  MentionReport,
  MentionSummary,
} from './utils/types.ts';
export { MentionsViewRepository } from './view.repository.ts';
export { mentionRuns, type MentionViewRow } from './view.schema.ts';
export { MentionsViewService } from './view.service.ts';
