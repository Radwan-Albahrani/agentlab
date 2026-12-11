// Ledger messages for a channel or people (with a poll, maybe) and edits of messages sent before: previewed for the
// owner unless they go to the task's own channel or review is off. Each preview card belongs to one ledger item.
import { isRecord } from '@agentlab/core/json';
import { emailOf } from '@agentlab/core/person-rules';
import { cases } from '@/features/cases/index.ts';
import { chat } from '@/features/channels/index.ts';
import { COMP, config, log } from '@/core/companion-config.ts';
import { gate, notices } from '@/features/outbox/index.ts';
import * as polls from './polls.ts';
import {
  attachments,
  buttons,
  keyOf,
  ledger,
  machine,
  type Item,
  type Json,
  type PollSpec,
  type Post,
  type Task,
} from '@/features/tasks/index.ts';
import { firstSentence, quote } from '@agentlab/platform/chat/text';
import { pyStr as str } from '@agentlab/platform/utils/json';
import { DAY_MS } from '@agentlab/platform/utils/time';
import { say } from '@agentlab/platform/chat/when';

export const MAX_OPTIONS = 10;
export const MAX_PEOPLE = 10;

export function inChannel(task: Task): boolean {
  return !chat.isDm(task.channel);
}

function isJson(v: unknown): v is Json {
  return isRecord(v);
}

// How a name is looked up: in which chat app, which people the task is about (picked among several of one name), and
// what Slack said of the emails (looked up before, since a lookup is a call).
interface Finder {
  where: string | null;
  prefer: readonly string[];
  emails: ReadonlyMap<string, [string | null, string]>;
}

const NO_FINDER: Finder = { where: null, prefer: [], emails: new Map() };
const MENTION = /<@!?(?:discord:)?([A-Za-z0-9]{6,})>|tg:\/\/user\?id=(\d+)/g;
const AN_ID = /^<?@?(?:[UW][A-Z0-9]{6,}|\d{4,})>?$|^discord:\d+$|tg:\/\/user\?id=/;

// The people a task is about: who it is for, who wrote in its thread (and where an errand came from) and who was
// mentioned there; never the owner or the companion.
async function aboutPeople(task: Task): Promise<string[]> {
  const ids = new Set<string>();
  const party = machine.party(task);
  if (party.kind !== 'owner') ids.add(party.user);
  const threads: [string, string][] = [[task.channel, task.thread_ts]];
  if (task.source_ch && task.source_thread) threads.push([task.source_ch, task.source_thread]);
  for (const [channel, thread] of threads) {
    for (const m of (await chat.replies(channel, thread)) ?? []) {
      if (!m.me && !m.bot) ids.add(m.user);
      for (const x of m.raw_text.matchAll(MENTION)) ids.add(x[1] ?? x[2] ?? '');
    }
  }
  ids.delete('');
  ids.delete(chat.owner(task.channel));
  ids.delete(chat.botUser());
  return [...ids];
}

async function finderFor(task: Task, names: readonly string[]): Promise<Finder> {
  const emails = new Map<string, [string | null, string]>();
  for (const n of names) {
    const email = emailOf(n);
    if (email && !emails.has(email)) emails.set(email, await chat.userByEmail(email, task.channel));
  }
  const named = names.some((n) => !emailOf(n) && !AN_ID.test(n.trim()));
  return { where: task.channel, prefer: named ? await aboutPeople(task) : [], emails };
}

// files: it carries files, so it may have no text.
function direct(
  names: readonly string[],
  text: string,
  poll: unknown,
  files = false,
  find: Finder = NO_FINDER,
): [Post | null, string] {
  if (poll) return [null, 'a poll goes to a channel, not to DMs'];
  if (names.length > MAX_PEOPLE) return [null, `that is more than ${MAX_PEOPLE} people; post it in a channel instead`];
  const ids: string[] = [];
  for (const n of names) {
    const email = emailOf(n);
    const [uid, problem] = email
      ? (find.emails.get(email) ?? [null, 'an email address has to be looked up first'])
      : chat.findUser(n, find.where, find.prefer);
    if (problem || uid === null) return [null, problem || (email ? 'no one has that email' : `no one is called ${n}`)];
    if (!ids.includes(uid)) ids.push(uid);
  }
  const said = text.trim().slice(0, 3000);
  if (!said && !files) return [null, 'there is nothing to send'];
  return [{ to: ids, text: said }, ''];
}

// '#general', or 'Ali by DM' (mentions and a channel link in Markdown).
export function where(post: Post, md = false): string {
  if (post.edit !== undefined) return post.where ?? '';
  if (post.to?.length) return `${post.to.map((u) => (md ? chat.mention(u) : chat.name(u))).join(', ')} by DM`;
  if (post.thread) return 'the thread';
  const ch = post.channel ?? '';
  return md ? chat.channelRef(ch) : `#${chat.channelName(ch) || ch}`;
}

// [post, problem]: the agent's message (its own JSON) as a clean post, or why it can't be used.
export function parse(p: Json, fallback = ''): [Post | null, string] {
  const to = p['to'];
  if (to) {
    const names = Array.isArray(to) ? to.map(str) : [str(to)];
    return direct(names, str(p['text']), p['poll']);
  }
  return toChannel(str(p['channel']), str(p['text']), p['poll'], fallback);
}

function toChannel(
  channel: string,
  text: string,
  rawPoll: unknown,
  fallback = '',
  files = false,
): [Post | null, string] {
  const known = chat.channels();
  const names = new Map(known.map((c) => [c.name, c.id]));
  let ch = channel.trim().replace(/^#+/, '') || fallback;
  ch = names.get(ch) ?? ch;
  if (!ch) return [null, 'it names no channel'];
  if (!known.some((c) => c.member && c.id === ch)) {
    const how = chat.slackTransport(ch) ? `Invite me there with \`/invite @${config.NAME}\`` : 'Add me to that group';
    return [null, `I am not in ${chat.channelRef(ch)}. ${how}, then reply here to try again`];
  }
  const post: Post = { channel: ch, text: text.trim().slice(0, 3000) };
  if (rawPoll && files) return [null, "a poll can't carry files: send them in a message of their own"];
  if (rawPoll) {
    const [poll, problem] = isJson(rawPoll)
      ? pollOf(rawPoll)
      : [null, `a poll needs a question and 2 to ${MAX_OPTIONS} different options`];
    if (!poll) return [null, problem];
    post.poll = poll;
  } else if (!post.text && !files) {
    return [null, 'there is nothing to post'];
  }
  return [post, ''];
}

function pollOf(p: Json): [PollSpec | null, string] {
  const question = str(p['question']).trim().slice(0, 300);
  const raw = Array.isArray(p['options']) ? (p['options'] as unknown[]) : [];
  const options = [...new Set(raw.map((o) => String(o).trim().slice(0, 75)).filter(Boolean))];
  if (!question || options.length < 2 || options.length > MAX_OPTIONS) {
    return [null, `a poll needs a question and 2 to ${MAX_OPTIONS} different options`];
  }
  const ms = Date.parse(String(p['closes']));
  if (Number.isNaN(ms)) return [null, 'the poll\'s "closes" is not an ISO 8601 time'];
  const closes = ms;
  const ahead = closes - Date.now();
  if (!(ahead > 0 && ahead < 30 * DAY_MS)) return [null, 'the poll must close in the future, within 30 days'];
  return [{ question, options, closes, multiple: Boolean(p['multiple']) }, ''];
}

// The names a message to people is written to.
function namesOf(it: Item): string[] {
  const raw = it.raw_to;
  return Array.isArray(raw) ? raw.map(String) : [it.label ?? ''];
}

// [post, problem] for a ledger message to a channel or people (files: it carries some), or an edit.
function target(task: Task, it: Item, files: boolean, find: Finder): [Post | null, string] {
  if (it.kind === 'edit') return edit(task, it);
  if (it.to === 'people') return direct(namesOf(it), it.text ?? '', it.poll, files, find);
  let ch = (it.label ?? '').replace(/^#+/, '');
  if (ch.startsWith('<#')) ch = ch.slice(2, -1);
  return toChannel(ch, it.text ?? '', it.poll, '', files);
}

// {id: item}: ledger messages that went to a channel or people (where they landed is in `msgs`).
function sentMessages(task: Task): Map<string, Item> {
  return new Map(
    ledger
      .items(task)
      .filter((i) => i.kind === 'message' && i.state === 'sent' && i.msgs?.length)
      .map((i) => [i.id, i]),
  );
}

function edit(task: Task, it: Item): [Post | null, string] {
  const sent = sentMessages(task);
  const m = sent.get(it.ref ?? '');
  if (!m) {
    const known = [...sent].map(([i, s]) => `${i} (${s.where ?? ''})`).join(', ') || 'none';
    return [null, `"id" names no message this task sent (its messages: ${known})`];
  }
  if (!it.text) return [null, 'the edit has no new text'];
  const msgs = m.msgs ?? [];
  return [{ edit: m.id, where: m.where ?? '', msgs, channel: msgs[0]?.[0] ?? '', text: it.text }, ''];
}

// The messages this task sent, for the agent to edit: '- 3: in #general: "Post-mortem is up…"'.
export function sentList(task: Task): string {
  return [...sentMessages(task)].map(([k, m]) => `- ${k}: ${m.where ?? ''}: "${firstSentence(m.text, 80)}"`).join('\n');
}

// The preview of a post (files: the paths that go with it).
export function previewMd(post: Post, files: readonly string[] = []): string {
  if (post.edit) return `**Edit your message ${post.where ?? ''} to:**\n${quote(post.text ?? '')}`;
  let md = `**To ${where(post, true)}:**${post.text ? `\n${quote(post.text)}` : ''}`;
  if (files.length) md += `\n_With ${attachments.described(files)}_`;
  if (post.poll) md += `\n\n${polls.describe(post.poll)}`;
  return md;
}

// A ledger message for a channel or people, or an edit: refused, sent at once (this channel, or review off), or a
// preview card for the owner.
export async function offer(task: Task, it: Item): Promise<void> {
  const files = attachments.ready(it);
  const find = it.kind === 'message' && it.to === 'people' ? await finderFor(task, namesOf(it)) : NO_FINDER;
  const [post, problem] = target(task, it, files.length > 0, find);
  if (problem || !post) {
    const help = it.kind === 'message' && it.to === 'people' && !Array.isArray(it.raw_to) ? ` (${gate.TO_HELP})` : '';
    ledger.move(task, it, 'refused', problem + help);
    return;
  }
  it.post = post;
  // its own channel goes at once, unless a routing rule asked for every post to wait (preview true)
  const here = inChannel(task) && post.channel === task.channel && task.preview !== true;
  if (here || task.preview === false) {
    ledger.move(task, it, 'approved', here ? 'this channel' : 'review is off');
    await send(task, it);
    return;
  }
  let md = `:outbox_tray: ${previewMd(post, files)}`;
  const held = attachments.held(it);
  if (held) md += `\n:no_entry: Held back: ${held}`;
  if (machine.party(task).kind !== 'owner') md += `\n\nAsked by **${chat.name(machine.party(task).user)}**`;
  const [at, atThread] = await notices.place('approval', task);
  const isEdit = Boolean(post.edit);
  const k = keyOf(task);
  const card = await chat.post(at, atThread, isEdit ? 'Edit this?' : 'Post this?', {
    md,
    note: isEdit ? 'Nothing has been changed yet.' : 'Nothing has been posted yet.',
    buttons: [
      ['post_send', isEdit ? 'Edit it' : post.to?.length ? 'Send it' : 'Post it', k, 'primary'],
      ['post_skip', isEdit ? "Don't edit" : post.to?.length ? "Don't send" : "Don't post", k, null],
    ],
    previews: true,
  });
  const ts = chat.must(card, 'the preview');
  ledger.move(task, it, 'awaiting_owner', '', { card: { ch: at, ts }, md });
  const what = isEdit ? `an edit of your message ${post.where ?? ''}` : `a message for ${where(post)}`;
  COMP.event('approval', `Asked you to check ${what}`, { task: k });
}

// The owner's Post / Don't on the preview `card`; a card already decided decides nothing.
export async function decide(task: Task, k: string, sendIt: boolean, card: string): Promise<void> {
  const it = ledger.onCard(task, card);
  if (it?.state !== 'awaiting_owner' || !it.post) return;
  const post = it.post;
  const line =
    (post.edit
      ? sendIt
        ? ':white_check_mark: Editing'
        : ':no_entry_sign: Not edited'
      : sendIt
        ? ':white_check_mark: Posting'
        : ':no_entry_sign: Not posted') + ` at ${say()}`;
  await buttons.updateCard(task, it, card, line, line);
  if (sendIt) {
    ledger.move(task, it, 'approved');
    await send(task, it);
  } else {
    ledger.move(task, it, 'rejected');
    COMP.event('skipped', 'You chose not to post it', { task: k });
  }
}

// An approved post or edit, out to the chat app: sent or failed.
export async function send(task: Task, it: Item): Promise<void> {
  const post = it.post;
  if (!post) return;
  if (post.edit) {
    await applyEdit(task, it, post);
    return;
  }
  const k = keyOf(task);
  const dest = where(post);
  const at: [string, string][] = [];
  const places: [string, string | null][] = [];
  let ts = '';
  const files = attachments.ready(it);
  try {
    if (post.poll) {
      const poll = await polls.start(post, k);
      task.poll = poll.id;
      ts = poll.ts;
    } else {
      for (const to of post.to?.length ? post.to : [post.channel ?? '']) {
        const destId = post.to?.length ? await chat.openDm(to) : to;
        places.push([destId, null]);
        if (post.text) {
          ts = chat.must(
            await chat.post(destId, null, firstSentence(post.text, 200), { md: post.text, previews: true }),
            'the message',
          );
          at.push([destId, ts]);
        }
      }
    }
  } catch (error) {
    log.warn('post failed:', error);
    ledger.move(
      task,
      it,
      'failed',
      `couldn't send it to ${dest}: ${String(error instanceof Error ? error.message : error).slice(0, 200)}`,
    );
    return;
  }
  if (files.length) await attachments.upload(it, places);
  const link = ts && !post.to?.length ? chat.permalink(post.channel ?? '', ts) : '';
  const what = post.poll ? 'Poll' : 'Message';
  let sent = post.to?.length ? `sent to ${dest}` : `posted in ${dest}`;
  if (it.attachments?.length) sent += ` · files: ${attachments.summary(it)}`;
  let line = `:white_check_mark: ${what} ${sent}${link ? ` · [open](${link})` : ''}`;
  if (post.poll) {
    line += ` · closes ${say(post.poll.closes, 'day')}`;
    let [dm, dmThread] = inChannel(task)
      ? await notices.place('finished', null, task.channel)
      : await notices.place('finished', task);
    if (inChannel(task) && !task.case && dm === chat.dmOwner(task.channel)) [dm, dmThread] = await cases.ownerDm(task);
    await chat.post(dm, dmThread, `Poll in ${dest}`, {
      note: `:bar_chart: ${post.poll.question} · in ${dest}${link ? ` · [open](${link})` : ''}`,
      buttons: [['poll_close', 'Close the poll now', task.poll ?? '', null]],
      previews: true,
    });
  }
  const [ch, thread] = await cases.ownerPlace(task);
  await chat.noteOnly(ch, thread, line);
  ledger.move(task, it, 'sent', `${what} ${sent}`, {
    where: post.to?.length ? `to ${dest}` : `in ${dest}`,
    msgs: at.length ? at : null,
  });
  COMP.event('sent', `${what} ${sent}`, { task: k, to: dest, detail: post.poll ? post.poll.question : post.text });
}

// Change a message this task sent, everywhere it went.
async function applyEdit(task: Task, it: Item, post: Post): Promise<void> {
  const msgs = post.msgs ?? [];
  const text = post.text ?? '';
  try {
    for (const [at, ts] of msgs)
      chat.must(await chat.update(at, ts, firstSentence(text, 200), { md: text }), 'the edit');
  } catch (error) {
    log.warn('edit failed:', error);
    ledger.move(
      task,
      it,
      'failed',
      `couldn't edit the message ${post.where ?? ''}: ${String(error instanceof Error ? error.message : error).slice(0, 200)}`,
    );
    return;
  }
  const edited = ledger.get(task, post.edit ?? '');
  if (edited) edited.text = text;
  const [at, ts] = msgs[0] ?? ['', ''];
  const link = at && !chat.isDm(at) ? chat.permalink(at, ts) : '';
  const [ch, thread] = await cases.ownerPlace(task);
  await chat.noteOnly(
    ch,
    thread,
    `:pencil2: Edited the message ${post.where ?? ''}${link ? ` · [open](${link})` : ''}`,
  );
  ledger.move(task, it, 'sent', '', { where: post.where ?? '' });
  COMP.event('sent', `Message edited ${post.where ?? ''}`, { task: keyOf(task), to: post.where ?? '', detail: text });
}

export function register(): void {
  chat.onAction(
    'post_send',
    buttons.ownerAction((t, k, ts) => decide(t, k, true, ts)),
  );
  chat.onAction(
    'post_skip',
    buttons.ownerAction((t, k, ts) => decide(t, k, false, ts)),
  );
}
