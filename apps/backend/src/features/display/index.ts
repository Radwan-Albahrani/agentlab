// The display feature: what the page shows, per item, whether the hub is presenting, and what a viewer may be shown.
import { Effect, Layer } from 'effect';
import { Answer } from '@/core/answer.ts';
import { DisplayController } from './controller.ts';
import { DisplayService } from './service.ts';

// What the display needs from the hub: its database (hub.db).
export const DisplayLayer = Layer.mergeAll(DisplayService.layer, DisplayController.layer);

// The hub's routes for it: where the hub's api lists them.
export const DISPLAY_ROUTES = Effect.runSync(
  Effect.map(DisplayController.make, ({ routes }) => routes).pipe(Effect.provide(Answer.layer)),
);

export { DisplayController } from './controller.ts';
export { displaySettings } from './utils/page.ts';
export { UnknownSetting } from './errors.ts';
export { DisplayRepository } from './repository.ts';
export { display, displayState } from './schema.ts';
export { DisplayService } from './service.ts';
export type { DisplayApi } from './utils/api.ts';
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
