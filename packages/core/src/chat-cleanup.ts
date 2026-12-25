// Which of the automatic chat cleanups an agent's owner turned on, all off until they do.
import { z } from 'zod';

export const ChatCleanup = z.object({
  helpers: z.boolean(), // helpers' chats deleted
  reviews: z.boolean(), // review chats deleted
  started: z.boolean(), // the other chats agentlab started deleted
  own: z.boolean(), // the person's own chats archived
  copies: z.boolean(), // T3's leftover /compact copies removed
  files: z.boolean(), // Claude's and Codex's session files of old and deleted chats removed
});
export type ChatCleanup = z.infer<typeof ChatCleanup>;

export const NO_CHAT_CLEANUP: ChatCleanup = {
  helpers: false,
  reviews: false,
  started: false,
  own: false,
  copies: false,
  files: false,
};
