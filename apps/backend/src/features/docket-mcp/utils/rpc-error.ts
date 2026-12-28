import { UNREACHABLE } from '@agentlab/core/mcp';
import type { Message } from '@/core/mcp-transport.ts';

// The JSON-RPC error answering `msg` (undefined for a notification, which takes no answer).
// notYet: the service is only starting, so a chat that starts now tries again (core/stdio-relay.ts).
export function rpcError(msg: Message, message: string, notYet = false): Message | undefined {
  const id = msg['id'];
  if (id === undefined || id === null) return undefined;
  return { jsonrpc: '2.0', id, error: { code: UNREACHABLE, message, ...(notYet ? { data: { notYet } } : {}) } };
}
