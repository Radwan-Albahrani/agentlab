// What a review says to the person who asked for it, posted and recorded as sent to them (the Sent list shows it).
import { chat } from '@/features/channels/index.ts';
import { send } from './host.ts';

export function tell(
  channel: string,
  thread: string | null,
  by: string | null,
  title: string,
  md?: string,
  note: string | null = null,
  task?: string,
): Promise<string | null> {
  // with nobody to name it is a notice in that thread, never a message to a made-up person
  return send({
    source: by ? 'review' : 'notice',
    ...(task ? { task } : {}),
    to: by ? chat.name(by) : chat.channelName(channel) || 'a thread',
    title: title.slice(0, 200),
    text: md ?? title,
    channel,
    thread,
    ...(md ? { post: { md, note } } : {}),
  });
}
