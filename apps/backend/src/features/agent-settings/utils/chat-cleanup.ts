// The chat cleanup in the agent's settings file: each kind is read on its own, and one that is missing or not valid is
// kept (off).
import { type ChatCleanup, ChatRule, FilesRule, NO_CHAT_CLEANUP } from '@agentlab/core/chat-cleanup';
import { CHAT_KINDS } from '@agentlab/core/cleanup-rules';
import { isRecord } from '@agentlab/platform/utils/json';
import { readSettings, writeSetting } from './settings.ts';

export const CHAT_CLEANUP = 'chat_cleanup';

export function readChatCleanup(file: string): ChatCleanup {
  const saved = readSettings(file)[CHAT_CLEANUP];
  // the older shape (a switch per kind) has no `chats`: all of it is off
  if (!isRecord(saved) || !isRecord(saved['chats'])) return NO_CHAT_CLEANUP;
  const chats = { ...NO_CHAT_CLEANUP.chats };
  for (const kind of CHAT_KINDS) chats[kind] = ChatRule.safeParse(saved['chats'][kind]).data ?? chats[kind];
  return {
    chats,
    copies: saved['copies'] === true,
    files: FilesRule.safeParse(saved['files']).data ?? NO_CHAT_CLEANUP.files,
  };
}

export const writeChatCleanup = (file: string, rules: ChatCleanup): void => {
  writeSetting(file, CHAT_CLEANUP, rules);
};
