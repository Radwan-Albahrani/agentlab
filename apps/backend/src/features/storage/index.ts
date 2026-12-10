// The storage feature: disk usage and the one disk budget. The host's side measures them (usage.json: stored, on-disk
// sizes, and one "used" figure), alerts as they fill and refuses heavy work past the budget; the hub's side is the
// Storage page and its buttons (the disks as the other screens read them are src/core/utils/disks.ts).
export { StorageApplier } from './applier.service.ts';
export { STORAGE_ROUTES } from './controller.ts';
export { StorageService } from './service.ts';
export {
  budgetRefusal,
  heavyRefusals,
  hostAgentFolder,
  isMount,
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
