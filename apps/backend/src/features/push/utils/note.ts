// A note an agent sent its owner, as the pushes it becomes, and what came of it.
import type { Note, Outcome } from '@agentlab/core/notify';
import { short } from '@/core/utils/text.ts';
import { ping } from './bark.ts';
import type { BarkSettings } from './settings.ts';
import type { Message, Ping } from './types.ts';

export function phoneFor(s: BarkSettings, bark: boolean): Outcome['phone'] {
  if (!bark || !s.device_key) return 'none';
  if (s.muted) return 'muted';
  return s.reregister ? 'no_token' : 'sent';
}

export function notePing(agent: string, person: string, note: Note, chat: string, url: string): Ping {
  return ping({
    person,
    title: `🔔 ${note.title || agent}`,
    subtitle: short(chat, 42),
    body: note.text,
    level: note.urgent ? 'timeSensitive' : note.quiet ? 'passive' : 'active',
    group: agent,
    kind: 'note',
    profile: agent,
    url,
    at: note.created,
  });
}

export function noteMessage(p: Ping, note: Note): Message {
  return { title: p.title, body: p.body, url: p.url, tag: `note/${note.id}`, silent: note.quiet };
}
