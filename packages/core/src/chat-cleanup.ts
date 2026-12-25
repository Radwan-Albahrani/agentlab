// What an agent's owner lets the automatic cleanup do with old chats and their files. Nothing until they say so.
import { z } from 'zod';
import { CHAT_ACTIONS, MAX_CLEANUP_DAYS, type ChatKind } from './cleanup-rules.ts';

const Days = z.number().int().min(1).max(MAX_CLEANUP_DAYS);

// what happens to one kind of chat once it has been quiet `days` days
export const ChatRule = z.object({ action: z.enum(CHAT_ACTIONS), days: Days });
export type ChatRule = z.infer<typeof ChatRule>;

// Claude's and Codex's own session files: `deletedDays` for those of deleted and helper chats, `days` for the rest,
// `fullDays` the shorter time while the agent's storage is over 70 % full
export const FilesRule = z.object({ on: z.boolean(), deletedDays: Days, days: Days, fullDays: Days });
export type FilesRule = z.infer<typeof FilesRule>;

export const ChatCleanup = z.object({
  chats: z.object({
    helpers: ChatRule,
    reviews: ChatRule,
    watches: ChatRule,
    tasks: ChatRule,
    runs: ChatRule,
    other: ChatRule,
    own: ChatRule,
  } satisfies Record<ChatKind, typeof ChatRule>),
  copies: z.boolean(), // T3's leftover /compact copies removed
  files: FilesRule,
});
export type ChatCleanup = z.infer<typeof ChatCleanup>;

const kept = (days: number): ChatRule => ({ action: 'keep', days });

// everything kept and off, with the days suggested for when the owner turns one on
export const NO_CHAT_CLEANUP: ChatCleanup = {
  chats: {
    helpers: kept(7),
    reviews: kept(7),
    watches: kept(30),
    tasks: kept(30),
    runs: kept(30),
    other: kept(30),
    own: kept(30),
  },
  copies: false,
  files: { on: false, deletedDays: 7, days: 30, fullDays: 14 },
};
