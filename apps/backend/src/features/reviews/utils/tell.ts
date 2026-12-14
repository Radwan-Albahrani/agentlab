// What a review says to the person who asked for it, posted and recorded as sent to them (the Sent list shows it).
import { chat } from '@/features/channels/index.ts';
import { send } from './host.ts';

export function tell(
  channel: string,
  thread: string,
  by: string | null,
  title: string,
  md?: string,
): Promise<string | null> {
  return send({
    source: 'review',
    to: by ? chat.name(by) : 'you',
    title: title.slice(0, 200),
    text: md ?? title,
    channel,
    thread,
    ...(md ? { post: { md } } : {}),
  });
}
