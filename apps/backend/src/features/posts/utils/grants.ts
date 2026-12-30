// A T3 chat's standing yes: after the owner allows one of its messages that quotes their words, later ones from the
// same chat to the same person go without asking. A no, a stop, the chat's end or a week without one ends it.
import { clip, oneLine } from '@agentlab/core/text-rules';
import { DAY_MS } from '@agentlab/platform/utils/time';
import { chat, send as sendOut } from '@/features/channels/index.ts';
import { conversations } from '@/features/conversations/index.ts';
import { bridgeClient as t3 } from '@/features/chats/index.ts';
import { gate } from '@/features/outbox/index.ts';
import {
  buttons,
  keyOf,
  OPEN_ITEMS,
  save,
  state,
  taskOf,
  tasking,
  type Item,
  type Post,
  type Task,
} from '@/features/tasks/index.ts';

export const UNUSED_MS = 7 * DAY_MS;

const itemKey = (task: Task, it: Item): string => `${keyOf(task)}|${it.id}`;
const grantKey = (task: Task, user: string): string => `${keyOf(task)}|${user}`;

// The one person a message goes to, when a standing yes could cover it: no group, files or poll.
function sole(it: Item, post: Post): string {
  const only = post.to?.length === 1 && !post.poll && !it.attachments?.length;
  return only ? (post.to?.[0] ?? '') : '';
}

// Are `words` ones this chat already has a standing yes for (the owner may have written again since)?
export function agreed(task: Task, words: string): boolean {
  return Object.entries(state.chat_grants ?? {}).some(
    ([k, g]) => k.startsWith(`${keyOf(task)}|`) && gate.quotes(g.asked, words) && gate.quotes(words, g.asked),
  );
}

// The owner's words this message quotes, kept until it is decided ('' when it quotes none of theirs).
export function note(task: Task, it: Item, words: string): void {
  if (words) (state.chat_asked ??= {})[itemKey(task, it)] = words;
}

const asked = (task: Task, it: Item): string => state.chat_asked?.[itemKey(task, it)] ?? '';

// May this message go without asking? Using a standing yes renews it.
export function allows(task: Task, it: Item, post: Post): boolean {
  const user = sole(it, post);
  const grant = user ? state.chat_grants?.[grantKey(task, user)] : undefined;
  if (!grant || !asked(task, it)) return false;
  if (Date.now() - grant.at >= UNUSED_MS) {
    delete state.chat_grants?.[grantKey(task, user)];
    return false;
  }
  grant.at = Date.now();
  delete state.chat_asked?.[itemKey(task, it)];
  return true;
}

// Would a yes to this message's card give the chat a standing yes?
export function offers(task: Task, it: Item, post: Post): boolean {
  return Boolean(sole(it, post) && asked(task, it));
}

export function end(task: Task, user: string): boolean {
  const had = Boolean(state.chat_grants?.[grantKey(task, user)]);
  delete state.chat_grants?.[grantKey(task, user)];
  return had;
}

// The people this chat has a standing yes for.
export function granted(task: Task): string[] {
  const mine = `${keyOf(task)}|`;
  return Object.keys(state.chat_grants ?? {})
    .filter((k) => k.startsWith(mine))
    .map((k) => k.slice(mine.length));
}

// The message as its chat is told of it.
function named(post: Post): string {
  const to = (post.to ?? []).map((user) => chat.name(user)).join(', ');
  return `your message${to ? ` to ${to}` : ''} (“${clip(oneLine(post.text ?? ''), 120)}”)`;
}

// What became of a card, said in the chat that asked for it: it only knows that the message waits.
function tell(task: Task, it: Item, text: string): Promise<void> {
  return tasking.followUp(task, text, null, `decided-${it.id}`, 'thread');
}

// The owner decided the card: a yes may give the standing yes (and says how to stop it), a no ends it.
export async function decided(task: Task, it: Item, post: Post, yes: boolean): Promise<void> {
  const words = asked(task, it);
  delete state.chat_asked?.[itemKey(task, it)];
  if (!yes) {
    for (const user of post.to ?? []) end(task, user);
    save();
    await tell(task, it, `Your owner said no to ${named(post)}. It was not sent. Don't send it again unless they ask.`);
    return;
  }
  if (it.state === 'failed') {
    await tell(task, it, `Your owner said yes to ${named(post)}, but it was not sent: ${it.note ?? 'it failed'}`);
    return;
  }
  const user = sole(it, post);
  if (!user || !words || state.chat_grants?.[grantKey(task, user)]) return;
  (state.chat_grants ??= {})[grantKey(task, user)] = { asked: words, at: Date.now() };
  save();
  const line = `${chat.name(user)} gets further updates from your T3 chat “${task.title}” without asking.`;
  await sendOut({
    source: 'notice',
    task: keyOf(task),
    to: 'you',
    title: 'Updates without asking',
    text: line,
    ...(await conversations.aim(task, 'owner')),
    post: { md: line, buttons: [['grant_stop', 'Stop updates', grantKey(task, user), null]] },
  });
}

// The quoted words of messages that are decided, gone or were refused.
function forgetDecided(): void {
  for (const k of Object.keys(state.chat_asked ?? {})) {
    const [task = '', item = ''] = k.split('|');
    const it = taskOf(task)?.items?.find((i) => i.id === item);
    if (!it || !OPEN_ITEMS.includes(it.state)) delete state.chat_asked?.[k];
  }
}

// Ends the standing yes of chats that were archived or deleted, and those unused for a week.
export async function sweep(): Promise<void> {
  forgetDecided();
  const threads = new Map<string, string[]>();
  for (const [k, grant] of Object.entries(state.chat_grants ?? {})) {
    if (Date.now() - grant.at >= UNUSED_MS) delete state.chat_grants?.[k];
    else {
      const thread = k.slice('chat-'.length, k.indexOf('|'));
      threads.set(thread, [...(threads.get(thread) ?? []), k]);
    }
  }
  if (threads.size) {
    const states = await t3.states([...threads.keys()]);
    for (const [thread, keys] of threads) {
      if (!states[thread] || states[thread].closed) for (const k of keys) delete state.chat_grants?.[k];
    }
  }
  save();
}

export function register(): void {
  chat.onAction(
    'grant_stop',
    buttons.ownerOnly(async (a) => {
      delete state.chat_grants?.[a.value];
      save();
      const line = 'Stopped: that chat asks again before it messages them.';
      await chat.update(a.channel, a.ts, line, { md: line });
    }),
  );
}
