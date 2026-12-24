// What `notify <args>` sends and prints.
import { parseArgs } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  NOTES_PER_CHAT_HOUR,
  NOTES_PER_HOUR,
  TEXT_MAX,
  TITLE_MAX,
  type notifyOwner,
  type Outcome,
} from '@agentlab/core/notify';
import type { Client } from '@agentlab/core';

export type NotifyCalls = Client<typeof notifyOwner>;

// how long the command waits to say what came of the note: the hub looks every 4 s
export const WAIT = { ms: 12_000, everyMs: 500 };

export const USAGE = `notify "<text>"    send your owner a notification, on their iPhone and their browsers (no one else)

  --title <title>   a heading (up to ${TITLE_MAX} characters; your agent's name by default)
  --urgent          time sensitive: it breaks through their Focus. Only for what can't wait
  --quiet           no sound
  --link <url>      what a tap opens (http(s) or t3code; this chat by default)

The text is plain, one line, up to ${TEXT_MAX} characters: say the result first, so it reads on a lock screen. No secrets
and no private details of others. At most ${NOTES_PER_CHAT_HOUR} notes an hour from one chat, ${NOTES_PER_HOUR} from all of them.
It answers what happened: sent, muted, or no device linked. Helper (child) chats don't notify: their parent does.`;

// What the owner hears of a finished chat without being told.
function mode(finished: Outcome['finished']): string {
  return finished === 'agent'
    ? 'They hear of a finished chat only when you say so: notify when work they wait for is done.'
    : 'A finished chat of yours also pings them by itself; this run won’t ping twice.';
}

export function said(o: Outcome): string {
  const browsers = o.browsers ? (o.browsers === 1 ? 'their browser' : `their ${o.browsers} browsers`) : '';
  const phone = {
    sent: '',
    muted: 'their iPhone is muted',
    no_token: 'their iPhone takes no pushes now (Bark has no push token: Notifications on the hub says how to fix it)',
    none: '',
  }[o.phone];
  const to = [o.phone === 'sent' ? 'their iPhone' : '', browsers].filter(Boolean).join(' and ');
  let line: string;
  if (to) line = `Sent to ${to}.${phone ? ` Not to the phone: ${phone}.` : ''}`;
  else if (phone) line = `Not sent: ${phone}.`;
  else line = 'Not sent: no device linked. They link one on the hub, under System > Notifications.';
  return `${line}\n${mode(o.finished)}`;
}

export async function noteOf(api: NotifyCalls, args: string[], thread: string, wait = WAIT): Promise<string> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      title: { type: 'string', default: '' },
      link: { type: 'string', default: '' },
      urgent: { type: 'boolean', default: false },
      quiet: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  if (values.help || !positionals.length) return USAGE;
  if (values.urgent && values.quiet) throw new Error('--urgent and --quiet don’t go together');
  const { id } = await api.send({
    thread,
    title: values.title,
    text: positionals.join(' '),
    urgent: values.urgent,
    quiet: values.quiet,
    link: values.link,
  });
  const until = Date.now() + wait.ms;
  while (Date.now() < until) {
    await sleep(wait.everyMs);
    const { outcome } = await api.outcome({ id });
    if (outcome) return said(outcome);
  }
  return 'Kept: the hub has not taken it yet. It goes as soon as it does (dropped after a day); don’t send it again.';
}
