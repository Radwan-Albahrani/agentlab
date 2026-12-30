// The contract between the agent's `message` command and a companion: files in the companion's folder under
// /workspace/.companion. The command writes messages/<id>.request.json, the companion answers in <id>.result.json, and
// what becomes of each message is in outbox/<chatFolder>/receipts.json, as for any task.
import { z } from 'zod';

export const MESSAGES_DIR = 'messages';
export const APPS_FILE = 'apps.json'; // the chat apps the companion has, written by it

export const AppsFile = z.strictObject({ apps: z.array(z.string()) });

export const MessageRequest = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('send'),
    thread: z.string().regex(/^[\w-]+$/), // the T3 chat that asks
    to: z.string(),
    text: z.string(),
    app: z.string(), // '' when none was named
    files: z.array(z.string()), // names, already in the chat's outbox folder
    asked: z.string(), // the owner's words that ask for it, '' when none were quoted
  }),
  z.strictObject({ type: z.literal('stop'), thread: z.string().regex(/^[\w-]+$/), to: z.string() }),
]);
export type MessageRequest = z.output<typeof MessageRequest>;

export const MessageResult = z.union([
  z.strictObject({ item: z.string() }), // the message's id in receipts.json
  z.strictObject({ refused: z.string() }),
  z.strictObject({ stopped: z.array(z.string()) }), // the people the chat may not update any more
]);
export type MessageResult = z.output<typeof MessageResult>;

// The outbox folder of a T3 chat's messages.
export const chatFolder = (thread: string): string => `chat-${thread}`;
