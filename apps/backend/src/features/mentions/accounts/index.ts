// The mentions feature, the agent's side: a companion @mentioned on a Docket issue runs here as a T3 chat in its role
// (runs.db's mentions), driven by its machine.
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
