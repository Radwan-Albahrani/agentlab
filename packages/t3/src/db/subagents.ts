// A Claude subagent's chat: it has no T3 runs, so whether it works is read off what its lead was told.
import { MINUTE_MS } from '@agentlab/platform/utils/time';
import { epochMs } from './index.ts';

export const NATIVE_AGENT = /native-thread.*?([0-9a-f]{12,})$/;
const SUBAGENT_STALE_MS = 20 * MINUTE_MS;

// Working until the lead hears its report (by its agent id), or it was silent too long.
export function subagentBusy(wTid: string, updated: string | null, reported: readonly string[], now?: number): boolean {
  const id = NATIVE_AGENT.exec(wTid)?.[1];
  if (!id) return false;
  if (reported.some((text) => text.includes(id))) return false;
  return (now ?? Date.now()) - epochMs(updated) < SUBAGENT_STALE_MS;
}
