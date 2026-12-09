// The display feature: what the page shows, per item, whether the hub is presenting, and what a viewer may be shown.
export { DISPLAY_ROUTES } from './controller.ts';
export { displaySettings } from './utils/page.ts';
export { UnknownSetting } from './errors.ts';
export { DisplayRepository } from './repository.ts';
export { display, displayState } from './schema.ts';
export { DisplayService, type DisplayApi } from './service.ts';
export {
  agentKey,
  companionKey,
  COMPANION_PARTS,
  items,
  MODES,
  modeOf,
  visible,
  type Display,
  type Item,
  type Mode,
} from './utils/items.ts';
export { resolveRoute } from './utils/resolve.ts';
export {
  as,
  inScope,
  mine,
  mineChannel,
  mineCompanion,
  mineSecret,
  person,
  seesTheAgent,
  shown,
  shownCompanion,
  shownProfiles,
  type Ctx,
} from './utils/scope.ts';
