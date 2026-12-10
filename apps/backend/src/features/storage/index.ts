// The storage feature: disk usage and the one disk budget. The host's side measures them (usage.json: stored, on-disk
// sizes, and one "used" figure), alerts as they fill and refuses heavy work past the budget; the hub's side is the
// Storage page and its buttons (the disks as the other screens read them are src/core/utils/disks.ts).
import { Effect, Layer } from 'effect';
import { StorageController } from './controller.ts';
import { StorageDisksService } from './disks.service.ts';
import { StorageService } from './service.ts';

// What the hub's side needs.
export const StorageLayer = Layer.mergeAll(StorageService.layer, StorageController.layer);

// The hub's routes for it: where the hub's api lists them.
export const STORAGE_ROUTES = Effect.runSync(
  Effect.provide(
    Effect.map(StorageController.make, ({ routes }) => routes),
    StorageService.layer,
  ),
);

const disks = StorageDisksService.make();

// Whether a path is a mount point, as the code that is not on Effect yet asks.
export const isMount = (path: string, mounts?: string): boolean => Effect.runSync(disks.isMount(path, mounts));

export { StorageApplierController } from './applier.controller.ts';
export { StorageApplierService } from './applier.service.ts';
export { StorageController } from './controller.ts';
export { StorageDisksService } from './disks.service.ts';
export { StorageService } from './service.ts';
export { StorageStoredService } from './stored.service.ts';
export {
  budgetRefusal,
  heavyRefusals,
  hostAgentFolder,
  lastBudget,
  MOUNTS,
  measuredBudget,
  scannedRows,
  sharesOf,
  startScan,
  usageOf,
  type Share,
  type StorageState,
} from './utils/storage.ts';
