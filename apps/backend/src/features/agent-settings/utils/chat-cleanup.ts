// The chat cleanup switches in the agent's settings file: a missing or unreadable one is off.
import type { ChatCleanup } from '@agentlab/core/chat-cleanup';
import { isRecord } from '@agentlab/platform/utils/json';
import { readSettings, writeSetting } from './settings.ts';

export const CHAT_CLEANUP = 'chat_cleanup';

export function readChatCleanup(file: string): ChatCleanup {
  const saved = readSettings(file)[CHAT_CLEANUP];
  const on = (key: keyof ChatCleanup): boolean => isRecord(saved) && saved[key] === true;
  return {
    helpers: on('helpers'),
    reviews: on('reviews'),
    started: on('started'),
    own: on('own'),
    copies: on('copies'),
    files: on('files'),
  };
}

export const writeChatCleanup = (file: string, switches: ChatCleanup): void => {
  writeSetting(file, CHAT_CLEANUP, switches);
};
