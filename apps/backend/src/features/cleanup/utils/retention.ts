// What becomes of T3's old chats (retention.service.ts does it): each kind of chat is kept, archived or deleted once it
// has been quiet the days its owner gave it, and kept until they say otherwise. Pinned chats and chats whose work is not
// over stay. T3 deletes a chat with its subagents and side chats, and archives it with its side chats, so a chat is
// judged with the chats under it.
import type { ChatCleanup } from '@agentlab/core/chat-cleanup';
import { CHAT_KINDS, type ChatKind } from '@agentlab/core/cleanup-rules';
import { DAY_MS } from '@agentlab/platform/utils/time';

export interface RetentionChat {
  id: string;
  parents: readonly string[]; // the chats it was started by or forked from
  kind: ChatKind; // own: a person's, or nobody can say
  sideChat: boolean;
  quietSince: number; // epoch ms, 0: unknown
  pinned: boolean;
  archived: boolean;
  hold: string; // why it is not over, or why that can't be read ('' none)
}

export type Act = 'delete' | 'archive';
export type Verdict = { act: Act } | { act: 'keep'; why: string };

const keep = (why: string): Verdict => ({ act: 'keep', why });

export const OFF = 'turned off';

// whether any kind of chat may go at all
export const anyChatsOn = (rules: ChatCleanup): boolean =>
  CHAT_KINDS.some((kind) => rules.chats[kind].action !== 'keep');

// The chat on its own, whatever is above or under it.
function alone(chat: RetentionChat, now: number, rules: ChatCleanup): Verdict {
  const { action, days } = rules.chats[chat.kind];
  if (action === 'keep') return keep(OFF);
  if (chat.pinned) return keep('pinned');
  if (chat.hold) return keep(chat.hold);
  if (!chat.quietSince) return keep('last activity unknown');
  if (now - chat.quietSince < days * DAY_MS) return keep('recent');
  if (action === 'delete') return { act: 'delete' };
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
export function verdicts(chats: readonly RetentionChat[], now: number, rules: ChatCleanup): Map<string, Verdict> {
  const byId = new Map(chats.map((c) => [c.id, c]));
  const children = new Map<string, RetentionChat[]>();
  for (const chat of chats)
    for (const parent of chat.parents) children.set(parent, [...(children.get(parent) ?? []), chat]);
  const out = new Map<string, Verdict>();

  const judge = (chat: RetentionChat): Verdict => {
    const done = out.get(chat.id);
    if (done) return done;
    out.set(chat.id, keep('a chat under it stays')); // what a loop in the lineage reads
    let verdict = alone(chat, now, rules);
    const above = chat.kind === 'helpers' && verdict.act !== 'keep' ? heldAbove(chat, byId) : '';
    if (above) verdict = keep(`its parent: ${above}`);
    const under = (children.get(chat.id) ?? []).map((c) => [c, judge(c)] as const);
    // deleting takes what is under it along, so all of that must be going for good; archiving takes the side chats, and
    // T3 refuses it while a delegated task runs
    const blocked =
      verdict.act === 'delete'
        ? under.some(([, v]) => v.act !== 'delete')
        : verdict.act === 'archive' &&
          under.some(([c, v]) => c.hold === 'running' || (c.sideChat && !c.archived && v.act === 'keep'));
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
): { chat: RetentionChat; act: Act }[] {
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
