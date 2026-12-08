// The cleanup's history in cleanup.json, for the hub: the last runs and the last preview. The cleanup feature is the
// file's only writer.
import { CleanupLog, type CleanupRun } from '@agentlab/core/host';
import type { WatchFolder } from '../../../../host/utils/watch-folder.ts';

const LOG = 'cleanup.json';
export const RUNS_KEPT = 30;
const ITEMS_KEPT = 500;

export function cleanupLog(store: WatchFolder): CleanupLog {
  const parsed = CleanupLog.safeParse(store.load(LOG));
  return parsed.success ? parsed.data : { runs: [], preview: null };
}

// A real run joins the history (newest first); a dry one replaces the last preview.
export function record(store: WatchFolder, run: CleanupRun): void {
  const log = cleanupLog(store);
  const kept = { ...run, items: run.items.slice(0, ITEMS_KEPT) };
  store.dump(LOG, run.dry ? { ...log, preview: kept } : { ...log, runs: [kept, ...log.runs].slice(0, RUNS_KEPT) });
}
