// The routing-rules feature, the hub's side: what a companion's owner chose for where its notices go, its routing rules
// and its instructions, kept in the companion's config.db (the hub is its one writer, the companion reads it).
export { ROUTING_ROUTES } from './controller.ts';
export {
  companionRouting,
  companionRoutingTry,
  deleteRule,
  moveRule,
  saveRule,
  setInstructions,
  setNotice,
} from './utils/rules.ts';
export { CompanionConfig, Refused, type Broken, type LegacySetting, type Routing } from './repository.ts';
