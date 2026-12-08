// The chats feature: whose each T3 chat is (runs.db's chats), for the companion bridge, @mention runs and the MCP relay.
export { CHAT_PURPOSES, chats, type Chat, type ChatPurpose } from './schema.ts';
export { ChatsRepository } from './repository.ts';
export { ChatsService, GRANT_WAIT_MS, START_KEPT_MS, type BridgeStart, type MentionStart } from './service.ts';
