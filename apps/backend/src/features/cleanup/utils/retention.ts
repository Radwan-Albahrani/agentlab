// What becomes of T3's old chats (retention.service.ts does it), each kind only where the owner switched it on: a helper's
// chat and a review's are deleted 7 days after they went quiet, any other chat agentlab started after 30, a chat a person
// started (or one of unknown origin) is archived after 30, never deleted.
// Pinned chats and chats whose work is not over stay. T3 deletes a chat with its subagents and side chats, and archives
// it with its side chats, so a chat is judged with the chats under it.
import type { ChatCleanup } from '@agentlab/core/chat-cleanup';
import { DAY_MS } from '@agentlab/platform/utils/time';
import { HELPER_DAYS, TRANSCRIPT_DAYS } from './sessions.ts';

export interface RetentionChat {
  id: string;
  parents: readonly string[]; // the chats it was started by or forked from
  origin: 'helper' | 'review' | 'agentlab' | 'person'; // person: a person's, or nobody can say
  sideChat: boolean;
  quietSince: number; // epoch ms, 0: unknown
  pinned: boolean;
  archived: boolean;
  hold: string; // why it is not over, or why that can't be read ('' none)
}

export type Verdict = { act: 'delete' | 'archive' } | { act: 'keep'; why: string };

const keep = (why: string): Verdict => ({ act: 'keep', why });

export const OFF = 'turned off';

// whether any kind of chat may go at all
export const anyChatsOn = (on: ChatCleanup): boolean => on.helpers || on.reviews || on.started || on.own;

const SWITCH = { helper: 'helpers', review: 'reviews', agentlab: 'started', person: 'own' } as const;

// The chat on its own, whatever is above or under it.
function alone(chat: RetentionChat, now: number, on: ChatCleanup): Verdict {
  if (!on[SWITCH[chat.origin]]) return keep(OFF);
  if (chat.pinned) return keep('pinned');
  if (chat.hold) return keep(chat.hold);
  if (!chat.quietSince) return keep('last activity unknown');
  const days = chat.origin === 'helper' || chat.origin === 'review' ? HELPER_DAYS : TRANSCRIPT_DAYS;
  if (now - chat.quietSince < days * DAY_MS) return keep('recent');
  if (chat.origin !== 'person') return { act: 'delete' };
  return chat.archived ? keep('already archived') : { act: 'archive' };
}

// The first reason anything above the chat is still going.
function heldAbove(chat: RetentionChat, byId: ReadonlyMap<string, RetentionChat>): string {
  const seen = new Set([chat.id]);
  const next = [...chat.parents];
  for (const id of next) {
    const parent = byId.get(id);
    if (!parent || seen.has(id)) continue;
    seen.add(id);
    if (parent.hold) return parent.hold;
    next.push(...parent.parents);
  }
  return '';
}

// Each chat's verdict. `chats` holds every chat T3 has not deleted, or whole families of them.
export function verdicts(chats: readonly RetentionChat[], now: number, on: ChatCleanup): Map<string, Verdict> {
  const byId = new Map(chats.map((c) => [c.id, c]));
  const children = new Map<string, RetentionChat[]>();
  for (const chat of chats)
    for (const parent of chat.parents) children.set(parent, [...(children.get(parent) ?? []), chat]);
  const out = new Map<string, Verdict>();

  const judge = (chat: RetentionChat): Verdict => {
    const done = out.get(chat.id);
    if (done) return done;
    out.set(chat.id, keep('a chat under it stays')); // what a loop in the lineage reads
    let verdict = alone(chat, now, on);
    const above = chat.origin === 'helper' && verdict.act === 'delete' ? heldAbove(chat, byId) : '';
    if (above) verdict = keep(`its parent: ${above}`);
    const under = (children.get(chat.id) ?? []).map((c) => [c, judge(c)] as const);
    const blocked =
      verdict.act === 'delete'
        ? under.some(([, v]) => v.act !== 'delete')
        : verdict.act === 'archive' &&
          under.some(([c, v]) => c.sideChat && v.act === 'keep' && v.why !== 'already archived');
    if (blocked) verdict = keep('a chat under it stays');
    out.set(chat.id, verdict);
    return verdict;
  };
  for (const chat of chats) judge(chat);
  return out;
}

// The chats to act on, those under another before it, so no command takes others with it.
export function inOrder(
  chats: readonly RetentionChat[],
  found: ReadonlyMap<string, Verdict>,
): { chat: RetentionChat; act: 'delete' | 'archive' }[] {
  const byId = new Map(chats.map((c) => [c.id, c]));
  const depths = new Map<string, number>();
  const depth = (chat: RetentionChat): number => {
    const known = depths.get(chat.id);
    if (known !== undefined) return known;
    depths.set(chat.id, 0);
    const parents = chat.parents.flatMap((id) => byId.get(id) ?? []);
    const d = parents.length ? 1 + Math.max(...parents.map(depth)) : 0;
    depths.set(chat.id, d);
    return d;
  };
  return chats
    .flatMap((chat) => {
      const v = found.get(chat.id);
      return v && v.act !== 'keep' ? [{ chat, act: v.act }] : [];
    })
    .toSorted((a, b) => depth(b.chat) - depth(a.chat));
}
