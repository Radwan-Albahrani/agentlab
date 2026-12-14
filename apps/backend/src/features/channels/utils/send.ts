// One message to a person or channel, posted and recorded together: the record (the messages table, which the hub's Sent
// list, the activity feed and the digest read) is made for every message, ok or not, with where it is and why the chat
// app did not take it, so what the owner sees of what the companion did is what went. It lives with the chat apps so every
// feature can send through it, and nothing else posts.
import type { PostOptions } from '@agentlab/platform/chat';
import type { SentMessage } from '@agentlab/platform/companion';
import { errorText } from '@agentlab/platform/utils/text';
import { COMP, log } from '@/core/companion-config.ts';
import * as chat from './chat.ts';
import { slack } from './slack-ref.ts';

export interface Outgoing extends SentMessage {
  channel: string;
  thread: string | null;
  notify?: string; // the plain text the chat app shows in a notification, when it is not the title
  post?: PostOptions;
  // Slack's own blocks, each way of showing the message in turn: the first the app takes goes (the mirror's copies)
  blocks?: readonly (readonly unknown[])[];
  filesOnly?: boolean; // nothing to post: the files that go (upload) are the message
  // the files that go after the text: the names that went (the message is recorded once they have)
  upload?: () => Promise<readonly string[]>;
  landed?: () => Promise<string | null>; // where the files landed, when the chat app did not say (read after upload)
}

let failure = '';

// Why the last message the chat app did not take was refused.
export const sentError = (): string => failure || chat.lastError();

async function posted(out: Outgoing): Promise<string | null> {
  failure = '';
  if (out.filesOnly) return '';
  if (!out.blocks) return chat.post(out.channel, out.thread, out.notify ?? out.title, out.post);
  for (const blocks of out.blocks) {
    try {
      const r = await slack().client.chat.postMessage({
        channel: out.channel,
        ...(out.thread ? { thread_ts: out.thread } : {}),
        text: (out.notify ?? out.title).slice(0, 3000),
        blocks: [...blocks] as never,
        unfurl_links: false,
        unfurl_media: false,
      });
      return r.ts ?? '';
    } catch (error) {
      const code = (error as { data?: { error?: unknown } }).data?.error;
      failure = `${errorText(error)}${typeof code === 'string' ? ` ${code}` : ''}`.slice(0, 200);
      log.warn('a message was refused:', failure);
    }
  }
  return null;
}

// Post `out` and record it; its ts, null when the chat app refused it (recorded too, with why: the caller says what it
// meant by it). A message of files alone gives '' (no ts).
export async function send(out: Outgoing): Promise<string | null> {
  const ts = await posted(out);
  let why = ts === null ? sentError() : '';
  let ok = ts !== null && out.ok !== false;
  let files = out.files ?? [];
  let at = ts || null;
  try {
    if (ts !== null && out.upload) files = await out.upload();
    if (ts !== null && !at && out.landed) at = await out.landed();
  } catch (error) {
    ok = false;
    why = errorText(error).slice(0, 300);
    throw error;
  } finally {
    COMP.sent({
      source: out.source,
      task: out.task,
      to: out.to,
      title: out.title,
      text: out.text ?? out.post?.md ?? out.notify ?? out.title,
      files,
      link: out.link ?? chat.messageLink(out.channel, at),
      ok,
      channel: out.channel,
      ts: at,
      thread: out.thread,
      why,
    });
  }
  return ts;
}
