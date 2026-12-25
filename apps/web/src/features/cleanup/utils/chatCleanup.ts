import type { ChatCleanup } from '@agentlab/core/chat-cleanup';

/** "Off", or how many of the chat cleanups are on. */
export function chatCleanupLine(switches: ChatCleanup): string {
  const on = Object.values(switches).filter(Boolean).length;
  return on ? `${on} on` : 'Off';
}
