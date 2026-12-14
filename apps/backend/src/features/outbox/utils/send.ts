// One message to a person or channel, posted and recorded together: the record (the messages table, which the hub's Sent
// list reads) is made only when the chat app took the message, so what Sent shows is what went. A delivery that is more
// than one post (a message with files, a poll, several recipients) records itself with COMP.sent once it is done.
import type { PostOptions } from '@agentlab/platform/chat';
import type { SentMessage } from '@agentlab/platform/companion';
import { COMP } from '@/core/companion-config.ts';
import { chat } from '@/features/channels/index.ts';

export interface Outgoing extends SentMessage {
  channel: string;
  thread: string | null;
  notify?: string; // the plain text the chat app shows in a notification, when it is not the title
  post?: PostOptions;
}

// Post `out` and record it; its ts, null when the chat app refused it (nothing is recorded then: the caller says why).
export async function send(out: Outgoing): Promise<string | null> {
  const ts = await chat.post(out.channel, out.thread, out.notify ?? out.title, out.post);
  if (ts) {
    COMP.sent({
      source: out.source,
      task: out.task,
      to: out.to,
      title: out.title,
      text: out.text,
      files: out.files,
      link: out.link ?? chat.messageLink(out.channel, ts),
    });
  }
  return ts;
}
