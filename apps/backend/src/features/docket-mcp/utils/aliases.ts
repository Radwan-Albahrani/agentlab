// An issue named by the word its answers use (identifier) or by `id`, where a tool takes `issue`.
import type { Message } from '@/core/mcp-transport.ts';
import type { Def } from './tool.ts';

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function withIssue(message: Message, defs: Record<string, Def>): Message {
  const params = message['params'];
  if (message['method'] !== 'tools/call' || !isRecord(params) || !isRecord(params['arguments'])) return message;
  const shape = defs[String(params['name'])]?.input.shape;
  const args = params['arguments'];
  const given = args['identifier'] ?? args['id'];
  if (!shape || !('issue' in shape) || args['issue'] !== undefined || typeof given !== 'string') return message;
  return { ...message, params: { ...params, arguments: { ...args, issue: given } } };
}
