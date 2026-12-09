// The mentions feature (Docket's side): a companion asked by @mention on an issue, and what its agent reports of it.
export { MentionsRepository, type MentionRow, type MentionsStore } from './repository.ts';
export {
  askCompanion,
  mentionReport,
  mentionRetrying,
  mentionsOf,
  mentionUnreached,
  type MentionCall,
} from './utils/mentions.ts';
export { mentionRuns } from './schema.ts';
