// The history setting: sent messages and logged activity older than the owner's retention go (none by default).
import { DAY_MS } from '@agentlab/platform/utils/time';
import { COMP, config, log } from '@/core/companion-config.ts';

// Deletes what is past the retention (nothing when it is forever); returns how many rows went.
export function pruneHistory(now = Date.now()): number {
  const days = config.retentionDays();
  if (!days) return 0;
  const removed = COMP.prune(now - days * DAY_MS);
  if (removed) log.info(`history: removed ${removed} rows older than ${days} days`);
  return removed;
}
