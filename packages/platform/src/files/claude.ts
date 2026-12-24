// How long Claude Code keeps its chats (cleanupPeriodDays in ~/.claude/settings.json, 30 days unless set). Past it, it
// deletes any chat's file, and the chat can't go on in T3. agentlab's own cleanup knows whose chat each file is
// (apps/backend's cleanup/utils/sessions.ts), so Claude Code leaves them to it.
import { isRecord } from '../utils/json.ts';

const KEEP_DAYS = 3650;

// The settings with Claude Code keeping its chats; undefined: no change (the person set their own days).
export function keepingChats(settings: unknown): Record<string, unknown> | undefined {
  const now = isRecord(settings) ? settings : {};
  return 'cleanupPeriodDays' in now ? undefined : { ...now, cleanupPeriodDays: KEEP_DAYS };
}
