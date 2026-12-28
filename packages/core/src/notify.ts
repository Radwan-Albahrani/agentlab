// A note an agent sends its own owner (the `notify` command): the Accounts app keeps it until the hub takes it on its
// ping poll, delivers it to the owner's devices and says what came of it. Times are epoch ms.
import { z } from 'zod';
import { call, Done } from './rpc.ts';

export const TITLE_MAX = 60;
export const TEXT_MAX = 300;
export const LINK_MAX = 500;
export const NOTES_PER_CHAT_HOUR = 6;
export const NOTES_PER_HOUR = 20; // all of one agent's chats together
export const PENDING_MAX = 20; // notes the hub takes in one look

// When the hub pushes a finished chat by itself: every one, or none (the agent says when).
export const FINISHED = ['every', 'agent'] as const;
export const Finished = z.enum(FINISHED);
export type Finished = z.infer<typeof Finished>;

export const Note = z.object({
  id: z.string().min(1).max(64),
  thread: z.string().max(400), // the T3 chat that sent it, '' outside T3
  title: z.string().max(TITLE_MAX),
  text: z.string().min(1).max(TEXT_MAX),
  urgent: z.boolean(),
  quiet: z.boolean(),
  link: z.string().max(LINK_MAX), // '': the chat that sent it
  created: z.number(),
});
export type Note = z.infer<typeof Note>;

export const Outcome = z.object({
  phone: z.enum(['sent', 'muted', 'no_token', 'none']),
  browsers: z.number().int().min(0),
  finished: Finished,
});
export type Outcome = z.infer<typeof Outcome>;

export const notifyOwner = {
  // refused (429) past the hourly limits
  send: call({
    method: 'POST',
    path: '/api/notes',
    input: Note.pick({ thread: true, title: true, text: true, urgent: true, quiet: true, link: true }),
    output: z.object({ id: z.string() }),
  }),
  // null while the hub has not taken it yet
  outcome: call({
    method: 'GET',
    path: '/api/notes/outcome',
    input: z.object({ id: z.string() }),
    output: z.object({ outcome: Outcome.nullable() }),
  }),
};

export const notifyHub = {
  pending: call({
    method: 'GET',
    path: '/api/notes/pending',
    input: z.object({}),
    output: z.object({ notes: z.array(Note).max(PENDING_MAX) }),
  }),
  taken: call({
    method: 'POST',
    path: '/api/notes/taken',
    input: z.object({ id: z.string(), outcome: Outcome }),
    output: Done,
  }),
};
