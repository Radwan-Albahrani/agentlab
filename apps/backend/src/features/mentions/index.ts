// The mentions feature: a companion @mentioned on a Docket issue. In the agent (Accounts) it runs as a T3 chat in its role
// (runs.db's mentions), driven by its machine. In Docket it is the mention as its agent reports it (mention_runs, a
// projection of those) and the ask that starts it.
export { mentions, type MentionRow } from './schema.ts';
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
export { MentionHost, MentionsService } from './service.ts';
export { GIVE_UP_S, MAX_CHATS, type Mention, type MentionDeps } from './utils/run.ts';
export { MentionViewRepository, type MentionViewRow, type MentionViewStore } from './view.repository.ts';
export {
  askCompanion,
  mentionReport,
  mentionRetrying,
  mentionsOf,
  mentionUnreached,
  type MentionCall,
} from './utils/mentions.ts';
export { mentionRuns } from './view.schema.ts';
