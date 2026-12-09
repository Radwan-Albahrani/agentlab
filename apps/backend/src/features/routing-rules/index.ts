// The routing-rules feature, the hub's side: what a companion's owner chose for where its notices go, its routing rules
// and its instructions, kept in the companion's config.db (the hub is its one writer, the companion reads it).
export { ROUTING_ROUTES } from './controller.ts';
export { Refused } from './errors.ts';
export { RoutingRulesRepository, type Json, type LegacySetting, type RoutingRulesStore } from './repository.ts';
export { RoutingRulesService, type RoutingRulesApi } from './service.ts';
export {
  companionRouting,
  companionRoutingTry,
  deleteRule,
  moveRule,
  saveRule,
  setInstructions,
  setNotice,
} from './utils/rules.ts';
export type { Broken, Routing } from './utils/policy.ts';
