// Ledger messages for a channel or people (with a poll, maybe) and edits of messages sent before: previewed for the
// owner unless they go to the task's own channel or review is off. Each preview card belongs to one ledger item.
import type { ChatApp } from '@agentlab/core/chat-apps';
import { isRecord } from '@agentlab/core/json';
import type { Resolution } from '@agentlab/core/people';
import { compareNames, nameOf } from '@agentlab/core/people-names';
import { emailOf } from '@agentlab/core/person-rules';
import { REMINDER_REPLY_VIA } from '@agentlab/core/vacation-rules';
import { cases } from '@/features/cases/index.ts';
import { chat, note, ownerChat, send as sendOut, type Aim, type Outgoing } from '@/features/channels/index.ts';
import { conversations } from '@/features/conversations/index.ts';
import { COMP, config, log } from '@/core/companion-config.ts';
import { gate, notices } from '@/features/outbox/index.ts';
import * as grants from './grants.ts';
import * as groups from './groups.ts';
import * as polls from './polls.ts';
import { shareLine } from './shares.ts';
import type { Share } from '@agentlab/core/channels';
import {
  attachments,
  buttons,
  keyOf,
  ledger,
  machine,
  state,
  tasking as tasks,
  tasksSince,
  tasksWithMessage,
  type Item,
  type Json,
  type Message,
  type PollSpec,
  type Post,
  type Task,
} from '@/features/tasks/index.ts';
import { isAmbiguous } from '@agentlab/platform/chat/people';
import { chars, firstSentence, MESSAGE_MAX, PIECE_MAX, quote } from '@agentlab/platform/chat/text';
import { pyStr as str } from '@agentlab/platform/utils/json';
import { DAY_MS, epochMs, SECOND_MS } from '@agentlab/platform/utils/time';
import { say } from '@agentlab/platform/chat/when';

export { parseEvent } from './events.ts';
export { parseGroup } from './groups.ts';
export { parseShare, shareCaption } from './shares.ts';

export const MAX_OPTIONS = 10;
export const MAX_NATIVE_OPTIONS = 12; // WhatsApp's own limit
export const MAX_PEOPLE = 10;

export function inChannel(task: Task): boolean {
  return !chat.isDm(task.channel);
}

function isJson(v: unknown): v is Json {
  return isRecord(v);
}

// How a name is looked up: first in the owner's people list (one person across their apps), which says the person and the
// app to write on; a name it doesn't know is looked up in the apps themselves: in the task's own chat app (`where` is its
// channel) or the app the agent named (`on`), else in the other connected apps when the task's has no one of that name.
// Which people the task is about (picked among several of one name), what the list said of each name, what each app said
// of the emails ("<app>:<email>": looked up before, since a lookup is a call; an app of null is the task's own).
interface Finder {
  where: string | null;
  own: ChatApp;
  on: ChatApp | null;
  elsewhere: readonly ChatApp[];
  prefer: readonly string[];
  people: ReadonlyMap<string, Resolution>;
  emails: ReadonlyMap<string, [string | null, string]>;
}

const NO_FINDER: Finder = {
  where: null,
  own: 'slack',
  on: null,
  elsewhere: [],
  prefer: [],
  people: new Map(),
  emails: new Map(),
};

// A person found: the app is null for the task's own; `via` says how the list picked an app that was neither named nor
// the task's own.
interface Found {
  app: ChatApp | null;
  id: string;
  via?: PostVia;
}

// One app's answer about a name: its id or why not. app null is the task's own.
type Asked = readonly [app: ChatApp | null, id: string | null, why: string];
const MENTION = /<@!?(?:discord:)?([A-Za-z0-9]{6,})>|tg:\/\/user\?id=(\d+)/g;
const WA_JID = /^\d+@(?:s\.whatsapp\.net|lid)$/;
const AN_ID =
  /^<?@?(?:[UW][A-Z0-9]{6,}|\d{4,})>?$|^discord:\d+$|tg:\/\/user\?id=|^\d+@(?:s\.whatsapp\.net|lid)$|^person:p[0-9a-f]{12}$/;

// Said in a receipt for an app that was not named: how it was picked.
type PostVia = NonNullable<Post['via']>;
const VIA_WORDS: Readonly<Record<PostVia, string>> = {
  last: 'where you last talked',
  only: 'their only app',
};

const PERSON_NAME = /^person:p[0-9a-f]{12}$/;

// The email a name is, '' for anything else (a WhatsApp JID looks like one and is an id).
function emailAddress(name: string): string {
  return WA_JID.test(name.trim()) ? '' : emailOf(name);
}

// The people a task is about: who it is for, who wrote in its thread (and where an errand came from) and who was
// mentioned there; never the owner or the companion.
async function aboutPeople(task: Task): Promise<string[]> {
  if (machine.fromT3(task)) return []; // it has no thread to read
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

// The apps a name is asked in, in order: the one the agent named, else the task's own and then the other connected ones.
function askedIn(find: Finder): (ChatApp | null)[] {
  return find.on ? [find.on] : [null, ...find.elsewhere];
}

async function finderFor(task: Task, names: readonly string[], named: string): Promise<Finder> {
  const own = chat.appOf(task.channel);
  const asked = chat.appNamed(named);
  // the app a T3 chat names is the only one asked, the owner's own included
  const on = asked && (asked !== own || machine.fromT3(task)) ? asked : null;
  const find: Finder = {
    where: task.channel,
    own,
    on,
    elsewhere: on ? [] : chat.apps().filter((a) => a !== own),
    prefer: [],
    people: new Map(),
    emails: new Map(),
  };
  const emails = new Map<string, [string | null, string]>();
  for (const n of names) {
    const email = emailAddress(n);
    if (!email) continue;
    for (const app of askedIn(find)) {
      const key = `${app ?? ''}:${email}`;
      if (emails.has(key)) continue;
      const got = app ? await chat.userByEmailIn(app, email) : await chat.userByEmail(email, task.channel);
      emails.set(key, got);
      if (got[0] !== null) break;
    }
  }
  const unnamed = names.some((n) => !emailAddress(n) && !AN_ID.test(n.trim()));
  const prefer = unnamed ? await aboutPeople(task) : [];
  return { ...find, prefer, people: await listed(task, names, find.on, prefer), emails };
}

// What the people list says of each name that is a name (or a person's ref), by the name as written. A list that can't be
// asked says nothing: the apps are asked about those names.
async function listed(
  task: Task,
  names: readonly string[],
  on: ChatApp | null,
  about: readonly string[],
): Promise<Map<string, Resolution>> {
  const found = new Map<string, Resolution>();
  const port = chat.people();
  if (!port) return found;
  const prefer = about.flatMap((u) => port.ref(u) ?? []);
  for (const n of names) {
    const name = n.trim();
    if (!name || found.has(name) || emailAddress(name) || (AN_ID.test(name) && !PERSON_NAME.test(name))) continue;
    try {
      found.set(name, await port.resolve({ name, own: port.channelOf(task.channel), on, prefer }));
    } catch (error) {
      log.warn('people list could not be asked:', error);
    }
  }
  return found;
}

// What each app in `apps` says of `name`.
function askAbout(name: string, find: Finder): Asked[] {
  const email = emailAddress(name);
  return askedIn(find).map((app): Asked => {
    const [id, why] = email
      ? (find.emails.get(`${app ?? ''}:${email}`) ?? [null, 'an email address has to be looked up first'])
      : app
        ? chat.findUserIn(app, name, find.prefer)
        : chat.findUser(name, find.where, find.prefer);
    return [app, id, why || (email ? 'no one has that email' : `no one is called ${name}`)];
  });
}

// The apps a person is on, as words: 'Slack and WhatsApp'.
function appWords(apps: readonly { app: ChatApp }[]): string {
  const labels = [...new Set(apps.map((s) => chat.appLabel(s.app)))];
  return labels.length > 1 ? `${labels.slice(0, -1).join(', ')} and ${labels.at(-1)}` : (labels[0] ?? 'no app');
}

const SHOWN_PEOPLE = 8; // of the people who share a name

// [the person, ''] or [null, why] from the people list's answer (it has at least one match): one person and the app to
// write on, or why not: several people share the name (each with the ref to write as "to"), or they are on several apps.
function pickPerson(name: string, res: Resolution, find: Finder): [Found | null, string] {
  const port = chat.people();
  const [one, ...more] = res.matches;
  if (!port || !one) return [null, `no one is called ${name}`];
  if (more.length) {
    const lines = res.matches
      .slice(0, SHOWN_PEOPLE)
      .map((m) => `${m.name} (person:${m.person}, on ${appWords(m.apps)})`);
    const rest = res.matches.length - lines.length;
    const others = rest ? ` and ${rest} more (write the full name to find them)` : '';
    return [
      null,
      `"${name}" matches ${res.matches.length} people: ${lines.join('; ')}${others}. Write "person:<id>" of the one you mean as "to".`,
    ];
  }
  if (!one.pick) {
    return [
      null,
      `${one.name} is on ${appWords(one.apps)}: write "on" with the app you mean, and the same name as "to"`,
    ];
  }
  const via = one.via === 'last' || one.via === 'only' ? one.via : undefined;
  return [
    { app: one.pick.app === find.own ? null : one.pick.app, id: port.uid(one.pick), ...(via ? { via } : {}) },
    '',
  ];
}

// [the person, ''] or [null, why]: the people list's person first; else the app the agent named answers alone; else the
// task's own, and only when it has no one of that name exactly one match in the other apps is the one meant. Several
// matches name each with its app and id.
function pick(name: string, find: Finder): [Found | null, string] {
  const listedAs = find.people.get(name.trim());
  if (listedAs?.matches.length) return pickPerson(name, listedAs, find);
  const [first, ...rest] = askAbout(name, find);
  if (!first) return [null, `no one is called ${name}`];
  if (first[1] !== null) return [{ app: first[0], id: first[1] }, ''];
  if (isAmbiguous(first[2]) || !rest.length) return [null, first[2]];
  const label = (app: ChatApp | null): string => chat.appLabel(app ?? find.own);
  const here = rest.filter((a) => a[1] !== null || isAmbiguous(a[2]));
  const only = here.length === 1 ? here[0] : undefined;
  if (only && only[1] !== null) return [{ app: only[0], id: only[1] }, ''];
  if (!here.length) return [null, `${first[2]} (also asked in ${rest.map((a) => label(a[0])).join(', ')}: no one)`];
  if (only) return [null, `${only[2]} (on ${label(only[0])}: write "on" and the id as "to" for the one you mean)`];
  const lines = here.map((a) =>
    a[1] !== null ? `${label(a[0])}: ${chat.name(a[1])} (${a[1]})` : `${label(a[0])}: ${a[2]}`,
  );
  return [
    null,
    `"${name}" is on more than one app: ${lines.join('; ')}. Write "on" (the app) and the id as "to" for the one you mean.`,
  ];
}

// files: it carries files, so it may have no text.
function direct(
  names: readonly string[],
  text: string,
  poll: unknown,
  files = false,
  find: Finder = NO_FINDER,
): [Post | null, string] {
  if (names.length > MAX_PEOPLE) return [null, `that is more than ${MAX_PEOPLE} people; post it in a channel instead`];
  const ids: string[] = [];
  const apps = new Set<ChatApp>();
  const vias = new Set<PostVia>();
  for (const n of names) {
    const [found, problem] = pick(n, find);
    if (problem || !found) return [null, problem || `no one is called ${n}`];
    apps.add(found.app ?? find.own);
    if (found.via) vias.add(found.via);
    if (!ids.includes(found.id)) ids.push(found.id);
  }
  if (apps.size > 1) {
    const where = [...apps].map((a) => chat.appLabel(a)).join(' and ');
    return [null, `those people are on ${where}: a message goes to one app, so send one to each`];
  }
  const said = text.trim().slice(0, MESSAGE_MAX);
  let spec: PollSpec | undefined;
  if (poll) {
    // WhatsApp's own poll can be asked in one person's chat
    if (ids.length !== 1 || !polls.native(ids[0] ?? '')) return [null, 'a poll goes to a channel, not to DMs'];
    if (files) return [null, POLL_FILES];
    const [got, problem] = pollOf(poll, MAX_NATIVE_OPTIONS);
    if (!got) return [null, problem];
    spec = got;
  }
  if (!said && !files && !spec) return [null, 'there is nothing to send'];
  const app = [...apps][0];
  const via = vias.has('last') ? 'last' : vias.has('only') ? 'only' : undefined;
  const elsewhere = app && app !== find.own;
  return [
    {
      to: ids,
      ...(elsewhere ? { app } : {}),
      ...(elsewhere && via ? { via } : {}),
      text: said,
      ...(spec ? { poll: spec } : {}),
    },
    '',
  ];
}

// '#general', 'Ali by DM' or, on another app than the task's, 'Idris Haddad on WhatsApp' (mentions and a channel link in
// Markdown).
// md: as mentions and links, for a card on `on` (someone on another app is named instead: a mention there is only an id).
export function where(post: Post, md = false, on?: ChatApp): string {
  const linked = (id: string): boolean => md && (!on || chat.appOf(id) === on);
  if (post.edit !== undefined) return post.where ?? '';
  if (post.to?.length) {
    const who = post.to.map((u) => (linked(u) ? chat.mention(u) : chat.name(u))).join(', ');
    const how = post.via ? ` (${VIA_WORDS[post.via]})` : '';
    return post.app ? `${who} on ${chat.appLabel(post.app)}${how}` : `${who} by DM`;
  }
  if (post.thread && !post.channel) return 'the thread';
  const ch = post.channel ?? '';
  if (post.poll && polls.native(ch)) return polls.placeName(ch);
  const ref = linked(ch) ? chat.channelRef(ch) : `#${chat.channelName(ch) || ch}`;
  return post.thread ? `a thread in ${ref}` : ref;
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
    // a name no connected app knows reads as a Slack channel: named as written then
    const ref = chat.apps().includes(chat.appOf(ch)) ? chat.channelRef(ch) : `#${ch}`;
    return [null, `I am not in ${ref}. ${how}, then reply here to try again`];
  }
  const post: Post = { channel: ch, text: text.trim().slice(0, MESSAGE_MAX) };
  if (rawPoll && files) return [null, POLL_FILES];
  if (rawPoll) {
    const [poll, problem] = pollOf(rawPoll, polls.native(ch) ? MAX_NATIVE_OPTIONS : MAX_OPTIONS);
    if (!poll) return [null, problem];
    post.poll = poll;
  } else if (!post.text && !files) {
    return [null, 'there is nothing to post'];
  }
  return [post, ''];
}

const POLL_FILES = "a poll can't carry files: send them in a message of their own";

function pollOf(raw: unknown, max: number): [PollSpec | null, string] {
  const p = isJson(raw) ? raw : {};
  const question = str(p['question'] ?? '')
    .trim()
    .slice(0, 300);
  const asked = Array.isArray(p['options']) ? (p['options'] as unknown[]) : [];
  const options = [...new Set(asked.map((o) => String(o).trim().slice(0, 75)).filter(Boolean))];
  if (!question || options.length < 2 || options.length > max) {
    return [null, `a poll needs a question and 2 to ${max} different options`];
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
  return Array.isArray(raw) ? raw.map(String) : [str(raw ?? it.label ?? '')];
}

// The owner wrote to a name on one app in a task about a person of a like name on another: the list is told they may be
// one person (a suggestion for the owner to confirm, never a link).
function noteSeen(names: readonly string[], find: Finder): void {
  const port = chat.people();
  if (!port || !find.prefer.length) return;
  for (const n of names) {
    const [found] = pick(n, find);
    const to = found && port.ref(found.id);
    if (!to) continue;
    for (const about of find.prefer) {
      const from = port.ref(about);
      if (!from || from.channel === to.channel) continue;
      if (compareNames(nameOf(n), nameOf(chat.name(about))) === 'none') continue;
      port.seen(from, to, 'sent-on').catch((error: unknown) => {
        log.warn('people list could not be told:', error);
      });
    }
  }
}

// `user` answered a message this task sent: when someone of a like name on another app is who the task is about, the list
// is told they may be one person.
export async function answeredOn(task: Task, user: string): Promise<void> {
  const port = chat.people();
  const to = port?.ref(user);
  if (!port || !to) return;
  const name = nameOf(chat.name(user));
  for (const about of await aboutPeople(task)) {
    const from = port.ref(about);
    if (!from || from.channel === to.channel || compareNames(name, nameOf(chat.name(about))) === 'none') continue;
    port.seen(from, to, 'answered-on').catch((error: unknown) => {
      log.warn('people list could not be told:', error);
    });
  }
}

// --- a message's map pin or contact card ------------------------------------------------------------------------------

export const CARD_ELSEWHERE = 'a contact card can only be sent on WhatsApp';

// Why this share can't go to `app`, '' when it can (a pin becomes a line elsewhere: channels' send).
export function unsendable(share: Share | undefined, app: ChatApp): string {
  return share?.kind === 'contact' && app !== 'whatsapp' ? CARD_ELSEWHERE : '';
}

// Someone's number waits for the owner's yes everywhere but their own self chat.
export function needsOk(share: Share | undefined, channel: string | undefined): boolean {
  return share?.kind === 'contact' && !(channel && chat.isDm(channel));
}

// Look up the person of a contact card among the owner's WhatsApp contacts: '' or why not (several of a name are listed).
export async function resolveShare(task: Task, it: Item): Promise<string> {
  const share = it.post?.share;
  if (share?.kind !== 'contact' || share.phone || share.id) return '';
  if (!chat.apps().includes('whatsapp')) return CARD_ELSEWHERE;
  const [found, why] = pick(share.name, await whatsappFinder(task, [share.name]));
  if (!found) return why.replace('as "to"', 'as the contact\'s "name"');
  it.post = { ...it.post, share: { ...share, id: found.id, name: chat.nameForAgent(found.id) } };
  return '';
}

// How names are looked up among the owner's WhatsApp people, whatever app the task is on.
async function whatsappFinder(task: Task, names: readonly string[]): Promise<Finder> {
  const prefer = await aboutPeople(task);
  return {
    where: task.channel,
    own: chat.appOf(task.channel),
    on: 'whatsapp',
    elsewhere: [],
    prefer,
    people: await listed(task, names, 'whatsapp', prefer),
    emails: new Map(),
  };
}

// --- a group made or changed (groups.ts), which always waits for the owner ---------------------------------------------

async function offerGroup(task: Task, it: Item): Promise<void> {
  const [post, problem] = await planGroup(task, it);
  if (!post) {
    ledger.move(task, it, 'refused', problem);
    return;
  }
  it.post = post;
  await preview(task, it, post);
}

// The group change worked out and kept on the item, as its preview; or why it can't be made.
async function planGroup(task: Task, it: Item): Promise<[Post | null, string]> {
  const ask = it.change?.['group'] as groups.GroupAsk;
  if (!chat.apps().includes('whatsapp')) return [null, groups.WHATSAPP_ONLY];
  const owner = chat.name(chat.owner(task.channel)).toLowerCase();
  const names = ask.people.filter((n) => !['owner', 'me', owner].includes(n.toLowerCase()));
  if (ask.action !== 'rename' && !names.length) return [null, 'it names nobody besides you'];
  const find = await whatsappFinder(task, names);
  const people: string[] = [];
  for (const name of names) {
    const [found, why] = pick(name, find);
    if (!found) return [null, why.replace('as "to"', 'in "people"')];
    if (!people.includes(found.id)) people.push(found.id);
  }
  const [group, problem] = await groups.findFor(ask, people);
  if (!group) return [null, problem];
  groups.keep(task, it, ask, group, people);
  const real = { ...ask, group: ask.group && group.name };
  const text = groups.sentence(
    real,
    people.map((id) => chat.name(id)),
  );
  it.text = groups.sentence(
    real,
    people.map((id) => chat.nameForAgent(id)),
  );
  return [{ edit: 'group', where: `the group "${ask.name || group.name}"`, channel: '', msgs: [], text }, ''];
}

// A message to the name of a group the companion made: that group, when the name is nobody and no channel.
async function madeGroup(it: Item, files: boolean): Promise<[Post | null, string] | null> {
  const to = it.to === 'channel' ? (it.label ?? '') : it.to === 'people' && !Array.isArray(it.raw_to) ? it.label : '';
  const name = str(to ?? '')
    .trim()
    .replace(/^#+/, '');
  if (!name || !chat.apps().includes('whatsapp')) return null;
  let found;
  try {
    found = (await chat.findGroups(name)).filter((g) => g.made);
  } catch (error) {
    log.warn('whatsapp groups could not be read:', error);
    return null;
  }
  const [group, ...more] = found;
  if (!group || more.length) return null;
  const post: Post = { channel: group.id, text: (it.text ?? '').trim().slice(0, MESSAGE_MAX), opens: true };
  if (it.poll) {
    const [poll, problem] = files ? [null, POLL_FILES] : pollOf(it.poll, MAX_NATIVE_OPTIONS);
    if (!poll) return [null, problem];
    post.poll = poll;
  }
  return [post, ''];
}

// [post, problem] for a ledger message to a channel or people (files: it carries some), or an edit.
function target(task: Task, it: Item, files: boolean, find: Finder): [Post | null, string] {
  if (it.kind === 'edit') return edit(task, it);
  if (it.to === 'people') return direct(namesOf(it), it.text ?? '', it.poll, files, find);
  let ch = (it.label ?? '').replace(/^#+/, '');
  if (ch.startsWith('<#')) ch = ch.slice(2, -1);
  const [post, problem] = toChannel(ch, it.text ?? '', it.poll, '', files);
  return post ? inThread(post, it) : [post, problem];
}

// A channel post that replies in a thread: the item holds the thread's ts and, from a message link, its channel.
function inThread(post: Post, it: Item): [Post | null, string] {
  const named = it.post;
  if (!named?.thread) return [post, ''];
  if (post.poll) return [null, "a poll can't go in a thread: post it in the channel"];
  if (named.channel && named.channel !== post.channel)
    return [null, '"thread" is a message in another channel than "to"'];
  return [{ ...post, thread: named.thread }, ''];
}

// The thread's first message (a reply's ts names its thread's root), or why there is none to reply to.
async function threadRoot(channel: string, thread: string): Promise<[string, string]> {
  if (!chat.history(channel)) return [thread, ''];
  const root = (await chat.replies(channel, thread))?.[0]?.ts;
  return root ? [root, ''] : ['', `"thread" is no message of ${chat.channelRef(channel)} that I can read`];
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

// What a reply answers: a task's message that went to this person, or a team reminder (its row in the messages table,
// whatever became of the task that sent it).
export type Answered = { task: Task; item: Item } | { reminder: { at: number; text: string } };

// A reminder of the team watch sent to this person within a day that no reply has started a case for yet.
function reminderTo(msg: Message): { at: number; text: string } | undefined {
  if (!msg.user || !chat.isDm(msg.channel) || msg.thread !== null) return undefined;
  const row = COMP.lastSent('reminder', chat.name(msg.user), Date.now() - DAY_MS);
  if (!row) return undefined;
  const answered = tasksSince(row.at).some(
    (t) => t.audit?.via === REMINDER_REPLY_VIA && t.party?.user === msg.user && epochMs(t.start) >= row.at,
  );
  return answered ? undefined : { at: row.at, text: row.text ?? '' };
}

// The task and message `msg` answers: a message that task sent by DM to this person (on any app), which `msg` replies
// to (its thread, or a WhatsApp quote); or, from someone with no access (who would only be refused), any message in that
// chat within a day. Of several, the latest one sent. Else the team reminder it follows, if any.
export function repliedTo(msg: Message, access: boolean): Answered | undefined {
  if (!msg.user || msg.bot) return undefined;
  let found: { task: Task; item: Item } | undefined;
  // a reply in a thread is to a message at that place, of a task however old; "lately" asks only the live ones
  const candidates = msg.thread === null ? Object.values(state.tasks) : tasksWithMessage(msg.channel, msg.thread);
  for (const task of candidates) {
    for (const item of ledger.items(task)) {
      if (item.kind !== 'message' || item.state !== 'sent' || !item.post?.to?.includes(msg.user)) continue;
      const spots = (item.msgs ?? []).filter(([ch]) => ch === msg.channel);
      const threaded = msg.thread !== null && spots.some(([, ts]) => ts === msg.thread);
      const lately = !access && msg.thread === null && spots.length > 0 && Date.now() - item.updated < DAY_MS;
      if ((threaded || lately) && (!found || item.updated > found.item.updated)) found = { task, item };
    }
  }
  if (found) return found;
  const reminder = reminderTo(msg);
  return reminder ? { reminder } : undefined;
}

// Is this item a deletion of a message the task sent (an edit that takes the whole message back)?
export function deletes(it: Item): boolean {
  return it.kind === 'edit' && it.change?.['delete'] === true;
}

// The message a deletion names. One that went only as a file, or before its ts was kept, is found in its thread when it
// is deleted (spotsOf).
function deletion(task: Task, it: Item): [Post | null, string] {
  const m = ledger.get(task, it.ref ?? '');
  if (m?.kind !== 'message' || m.state !== 'sent' || m.change?.['deleted'])
    return [null, '"id" names no message this task sent that is still there (receipts.json has each message\'s id)'];
  const msgs = m.msgs ?? [];
  const at = m.where ?? (m.to === 'thread' ? 'in this thread' : `to ${m.label ?? 'them'}`);
  return [{ edit: m.id, where: at, msgs, channel: msgs[0]?.[0] ?? task.channel }, ''];
}

// Is this item a pin (days) or an unpin (0) of a message?
export function pins(it: Item): boolean {
  return it.kind === 'edit' && typeof it.change?.['pin'] === 'number';
}

// The message a pin names: one the task sent, or "replied", the one the request replies to.
function pinning(task: Task, it: Item): [Post | null, string] {
  let post: Post;
  if (it.ref === 'replied') {
    if (machine.fromT3(task)) return [null, 'a T3 chat has no message it replies to'];
    const msgs: [string, string][] = [[task.channel, task.thread_ts]];
    post = { edit: 'replied', where: 'the message you replied to', msgs, channel: task.channel };
  } else {
    const [found, problem] = deletion(task, it);
    if (!found) return [null, problem];
    if (!found.msgs?.length) return [null, "that message can't be found in the chat to pin it"];
    post = found;
  }
  const app = chat.appOf(post.channel);
  if (app !== 'whatsapp') return [null, `${config.NAME} can't pin messages on ${chat.appLabel(app)}: WhatsApp only`];
  return [post, ''];
}

function edit(task: Task, it: Item): [Post | null, string] {
  if (deletes(it)) return deletion(task, it);
  if (pins(it)) return pinning(task, it);
  const sent = sentMessages(task);
  const m = sent.get(it.ref ?? '');
  if (!m) {
    const known = [...sent].map(([i, s]) => `${i} (${s.where ?? ''})`).join(', ') || 'none';
    return [null, `"id" names no message this task sent (its messages: ${known})`];
  }
  if (m.poll) return [null, 'a poll is changed with "poll_change", not "edit"'];
  if (!it.text) return [null, 'the edit has no new text'];
  const event = it.post?.event;
  if (m.post?.event && !event)
    return [null, 'that message is an event: change it with "event", the whole event ("cancelled": true cancels it)'];
  if (event && !m.post?.event) return [null, 'that message is not an event'];
  const msgs = m.msgs ?? [];
  const change = { edit: m.id, where: m.where ?? '', msgs, channel: msgs[0]?.[0] ?? '', text: it.text };
  return [{ ...change, ...(event ? { event } : {}) }, ''];
}

// The messages this task sent, for the agent to edit: '- 3: in #general: "Post-mortem is up…"'.
export function sentList(task: Task): string {
  return [...sentMessages(task)].map(([k, m]) => `- ${k}: ${m.where ?? ''}: "${firstSentence(m.text, 80)}"`).join('\n');
}

// ' — from your own number' for people whose app has the companion write as the owner's own account (WhatsApp).
export function fromOwn(post: Post): string {
  return post.to?.some((u) => chat.writesAsOwner(u)) ? ' — from your own number' : '';
}

// The preview of a post (files: the paths that go with it).
export function previewMd(post: Post, files: readonly string[] = [], on?: ChatApp): string {
  if (post.edit) return `**Edit your message ${post.where ?? ''} to:**\n${quote(post.text ?? '')}`;
  const card = post.share?.kind === 'contact' ? post.share.name : '';
  const whom = post.to?.length ? `with ${where(post, true, on)}` : card ? chat.via(post.channel ?? '') : '';
  const head = card ? `Share ${card}'s number ${whom}` : `To ${where(post, true, on)}`;
  let md = `**${head}${fromOwn(post)}:**${post.text ? `\n${quote(post.text)}` : ''}`;
  if (post.share) md += `\n${shareLine(post.share)}`;
  if (files.length) md += `\n_With ${attachments.described(files)}_`;
  if (post.poll) md += `\n\n${polls.describe(post.poll, polls.native(post.channel ?? post.to?.[0] ?? ''))}`;
  return md;
}

// Does this edit only change what the owner alone reads? Then they have nothing to approve, whoever asked for it.
function toOwnerOnly(it: Item, post: Post): boolean {
  const msgs = post.msgs ?? [];
  return it.kind === 'edit' && !deletes(it) && !pins(it) && msgs.length > 0 && msgs.every(([ch]) => ownerChat(ch));
}

// A ledger message for a channel or people, or an edit: refused, sent at once (this channel, or review off), or a
// preview card for the owner.
export async function offer(task: Task, it: Item): Promise<void> {
  if (groups.isGroup(it)) return offerGroup(task, it);
  const files = attachments.ready(it);
  // before it is checked, the item's post holds only the app the agent named ("on"), if any
  const find =
    it.kind === 'message' && it.to === 'people' ? await finderFor(task, namesOf(it), it.post?.app ?? '') : NO_FINDER;
  const first = target(task, it, files.length > 0, find);
  const made = first[0] || it.kind !== 'message' ? null : await madeGroup(it, files.length > 0);
  const [post, problem] = made ?? first;
  if (problem || !post) {
    const help =
      it.kind === 'message' && it.to === 'people' && !Array.isArray(it.raw_to) && !machine.fromT3(task)
        ? ` (${gate.TO_HELP})`
        : '';
    ledger.move(task, it, 'refused', problem + help);
    return;
  }
  if (post.thread && post.channel) {
    const [root, why] = await threadRoot(post.channel, post.thread);
    if (why) {
      ledger.move(task, it, 'refused', why);
      return;
    }
    post.thread = root;
  }
  if (it.kind === 'message' && it.post?.event) post.event = it.post.event;
  const share = it.kind === 'message' ? it.post?.share : undefined;
  if (share) {
    const why = unsendable(share, chat.appNamed(post.app ?? '') ?? chat.appOf(post.channel ?? task.channel));
    if (why) {
      ledger.move(task, it, 'refused', why);
      return;
    }
    post.share = share;
  }
  const card = needsOk(share, post.channel);
  it.post = post;
  if (it.kind === 'message' && it.to === 'people') {
    noteSeen(namesOf(it), find);
    if (post.to?.length) it.label = post.to.map((u) => chat.name(u)).join(', '); // whom it found, not what the agent wrote
  }
  // the owner's task's own channel goes at once, unless a routing rule asked for every post to wait (preview true)
  const here =
    inChannel(task) &&
    post.channel === task.channel &&
    machine.party(task).kind === 'owner' && // anyone else's conversation is previewed: the thread is not the owner's alone
    task.preview !== true;
  const off = task.preview === false && !task.audit?.elsewhere; // a tag elsewhere never writes to others unseen
  if (machine.fromT3(task) && !card && grants.allows(task, it, post)) {
    ledger.move(task, it, 'approved', 'you allowed this chat');
    await send(task, it);
    return;
  }
  if (toOwnerOnly(it, post)) {
    ledger.move(task, it, 'approved', "the owner's own chat");
    await send(task, it);
    return;
  }
  const asked = deletes(it) || pins(it);
  if (!it.approve && !card && !post.opens && (here || off || asked)) {
    ledger.move(task, it, 'approved', here ? 'this channel' : asked ? 'asked for' : 'review is off');
    await send(task, it);
    return;
  }
  await preview(task, it, post);
}

// A message for the conversation's own thread (`there`) that waits for the owner's yes first.
export async function hold(task: Task, it: Item, there: Aim): Promise<void> {
  const share = it.post?.share;
  const event = it.post?.event;
  it.post = {
    channel: there.channel,
    text: it.text ?? '',
    ...(there.thread ? { thread: there.thread } : {}),
    ...(share ? { share } : {}),
    ...(event ? { event } : {}),
  };
  await preview(task, it, it.post);
}

// A poll written to the conversation itself ("thread", "owner", its person): WhatsApp's own goes right there; `wait`:
// the owner looks first.
export async function pollHere(task: Task, it: Item, there: Aim, wait: boolean): Promise<void> {
  if (!polls.native(there.channel)) {
    ledger.move(task, it, 'refused', 'a poll can\'t go in a thread: write the channel as "to"');
    return;
  }
  const [poll, problem] = attachments.ready(it).length ? [null, POLL_FILES] : pollOf(it.poll, MAX_NATIVE_OPTIONS);
  if (!poll) {
    ledger.move(task, it, 'refused', problem);
    return;
  }
  it.post = { channel: there.channel, text: it.text ?? '', poll };
  if (wait) {
    await preview(task, it, it.post);
    return;
  }
  ledger.move(task, it, 'approved', 'this chat');
  await send(task, it);
}

interface Asks {
  title: string;
  note: string;
  yes: string;
  no: string;
  what: string;
}

// The words of a preview's card.
function asks(it: Item, post: Post): Asks {
  const its = post.where ?? '';
  if (groups.isGroup(it)) {
    const fresh = (it.change?.['resolved'] as { action?: string } | undefined)?.action === 'create';
    return {
      title: fresh ? 'Create this group?' : 'Change this group?',
      note: 'Nothing has been changed yet.',
      yes: fresh ? 'Create it' : 'Do it',
      no: fresh ? "Don't create" : 'Leave it',
      what: `a change of ${its}`,
    };
  }
  if (deletes(it)) {
    return {
      title: 'Delete this?',
      note: 'Nothing has been deleted yet.',
      yes: 'Delete it',
      no: 'Keep it',
      what: `a deletion of your message ${its}`,
    };
  }
  if (pins(it)) {
    const off = it.change?.['pin'] === 0;
    return {
      title: off ? 'Unpin this?' : 'Pin this?',
      note: 'Nothing has been changed yet.',
      yes: off ? 'Unpin it' : 'Pin it',
      no: 'Leave it',
      what: `${off ? 'an unpin' : 'a pin'} of ${post.edit === 'replied' ? its : `your message ${its}`}`,
    };
  }
  if (post.edit) {
    return {
      title: 'Edit this?',
      note: 'Nothing has been changed yet.',
      yes: 'Edit it',
      no: "Don't edit",
      what: `an edit of your message ${its}`,
    };
  }
  const [yes, no] = post.to?.length ? ['Send it', "Don't send"] : ['Post it', "Don't post"];
  return { title: 'Post this?', note: 'Nothing has been posted yet.', yes, no, what: `a message for ${where(post)}` };
}

// The preview card, in the owner's private chat only, whose buttons decide what becomes of the item.
async function preview(task: Task, it: Item, post: Post): Promise<void> {
  const says = asks(it, post);
  const to = await notices.place('approval', task);
  const shown = groups.isGroup(it)
    ? `**${post.text ?? ''}**`
    : deletes(it)
      ? deletionMd(task, post)
      : pins(it)
        ? pinMd(task, it, post)
        : previewMd(post, attachments.ready(it), chat.appOf(to.channel));
  let md = `:outbox_tray: ${shown}`;
  const held = attachments.held(it);
  if (held) md += `\n:no_entry: Held back: ${held}`;
  if (machine.party(task).kind !== 'owner') md += `\n\nAsked by **${chat.name(machine.party(task).user)}**`;
  if (machine.fromT3(task)) {
    md += `\n\nFrom your T3 chat “${task.title}”.`;
    if (grants.offers(task, it, post))
      md += ` A yes also lets this chat keep updating ${chat.name(post.to?.[0] ?? '')} without asking.`;
  }
  const k = keyOf(task);
  const card = await sendOut({
    source: 'notice',
    task: k,
    to: 'you',
    title: says.title,
    text: md,
    ...to,
    post: {
      md,
      note: says.note,
      buttons: [
        ['post_send', says.yes, k, 'primary'],
        ['post_skip', says.no, k, null],
      ],
      previews: true,
      ...(tasks.underNotice(task, to) ? { broadcast: true } : {}),
    },
  });
  const ts = chat.must(card, 'the preview');
  ledger.move(task, it, 'awaiting_owner', '', { card: { ch: to.channel, ts }, md });
  COMP.event('approval', `Asked you to check ${says.what}`, { task: k });
}

// The owner's Post / Don't on the preview `card`; a card already decided decides nothing.
export async function decide(task: Task, k: string, sendIt: boolean, card: string): Promise<void> {
  const it = ledger.onCard(task, card);
  if (it?.state !== 'awaiting_owner' || !it.post) return;
  const post = it.post;
  const line =
    (deletes(it)
      ? sendIt
        ? ':white_check_mark: Deleting'
        : ':no_entry_sign: Kept'
      : pins(it) || groups.isGroup(it)
        ? sendIt
          ? ':white_check_mark: Doing it'
          : ':no_entry_sign: Left as it was'
        : post.edit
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
  if (machine.fromT3(task)) await grants.decided(task, it, post, sendIt);
}

// An approved post or edit, out to the chat app: sent or failed.
export async function send(task: Task, it: Item): Promise<void> {
  const post = it.post;
  if (!post) return;
  if (groups.isGroup(it)) {
    await groups.applyGroup(task, it);
    return;
  }
  if (deletes(it)) {
    await applyDelete(task, it, post);
    return;
  }
  if (pins(it)) {
    await applyPin(task, it, post);
    return;
  }
  if (post.edit) {
    await applyEdit(task, it, post);
    return;
  }
  const k = keyOf(task);
  const dest = where(post);
  const at: [string, string][] = [];
  const places: Aim[] = [];
  let ts = '';
  let cut = '';
  let pollChannel = post.channel ?? '';
  const files = attachments.ready(it);
  const what = post.poll ? 'Poll' : 'Message';
  const sentTo = post.to?.length ? `sent to ${dest}${fromOwn(post)}` : `posted in ${dest}`;
  const row = (to: Aim, text: string, upload: (() => Promise<readonly string[]>) | null): Outgoing => ({
    source: 'post',
    task: k,
    to: dest,
    title: `${what} ${sentTo}`,
    text,
    ...to,
    filesOnly: !post.text,
    notify: firstSentence(text, 200),
    post: {
      md: text,
      previews: true,
      ...(post.share ? { share: post.share } : {}),
      ...(post.event ? { event: post.event } : {}),
    },
    ...(upload ? { upload } : {}),
  });
  try {
    if (post.opens) await chat.openGroup(post.channel ?? '');
    if (post.poll) {
      const person = post.to?.[0];
      if (person) pollChannel = (await conversations.aim(null, 'asker', { person, dm: true })).channel;
      const poll = await polls.start({ ...post, channel: pollChannel }, k);
      task.poll = poll.id;
      ts = poll.ts;
      if (poll.head) at.push([pollChannel, poll.head]);
      at.push([pollChannel, ts]);
    } else {
      const recipients = post.to?.length ? post.to : [post.channel ?? ''];
      for (const [i, to] of recipients.entries()) {
        // a person named is written to in their private chat; a channel the agent named is read by everyone in it
        const place: Aim = post.to?.length
          ? await conversations.aim(null, 'asker', { person: to, dm: true })
          : it.to === 'colleague' // held in their own thread (hold)
            ? await conversations.aim(task, 'asker', { at: 'thread' })
            : { channel: to, thread: post.thread ?? null, audience: 'thread' };
        places.push({ ...place, thread: post.thread ?? null });
        // the files go to every place once the last message is out, and are recorded with it
        const withFiles =
          files.length && i === recipients.length - 1
            ? async () => {
                await attachments.upload(it, places);
                return attachments.sentNames(it);
              }
            : null;
        if (post.text) {
          ts = chat.must(await sendOut(row(places[i] ?? place, post.text, withFiles)), 'the message');
          cut ||= chat.partial(); // the first part is out: never sent again
          at.push([place.channel, ts]);
        } else if (withFiles) {
          await sendOut(row(places[i] ?? place, '', withFiles));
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
  const link = ts && !post.to?.length ? chat.permalink(post.channel ?? '', ts) : '';
  let sent = sentTo;
  if (it.attachments?.length) sent += ` · files: ${attachments.summary(it)}`;
  let line = `:white_check_mark: ${what} ${sent}${link ? ` · [open](${link})` : ''}`;
  const native = Boolean(post.poll) && polls.native(pollChannel);
  if (post.poll) line += ` · closes ${say(post.poll.closes, 'day')}`;
  if (post.poll && !native) {
    // WhatsApp has no buttons: its owner closes a poll from the hub or by asking
    let notice = inChannel(task)
      ? await notices.place('finished', null, task.channel)
      : await notices.place('finished', task);
    if (inChannel(task) && notice.channel === conversations.ownerAim({ where: task.channel }).channel) {
      notice = await conversations.aim(task, 'owner');
    }
    await sendOut({
      source: 'notice',
      task: k,
      to: 'you',
      title: `Poll in ${dest}`,
      text: `${post.poll.question} · in ${dest}`,
      ...notice,
      post: {
        note: `:bar_chart: ${post.poll.question} · in ${dest}${link ? ` · [open](${link})` : ''}`,
        buttons: [['poll_close', 'Close the poll now', task.poll ?? '', null]],
        previews: true,
      },
    });
  }
  // a T3 chat's updates are not announced one by one: they are in Sent
  if (!machine.fromT3(task)) {
    const to = await conversations.aim(task, 'owner');
    if (!native || to.channel !== pollChannel) await note({ ...to, line }); // a poll there says so itself
  }
  ledger.move(task, it, 'sent', `${what} ${sent}${cut ? ` · ${cut} (not sent again)` : ''}`.slice(0, 400), {
    where: post.to?.length ? `to ${dest}` : `in ${dest}`,
    msgs: at.length ? at : null,
    apart: post.text ? true : undefined, // the text went as its own message, the files after
  });
  if (cut) await cases.warnPartly(task, cut);
}

function deletionMd(task: Task, post: Post): string {
  const m = ledger.get(task, post.edit ?? '');
  const files = m?.attachments?.length ? `\n_With ${attachments.summary(m)}_` : '';
  const said = m?.text || (isJson(m?.poll) ? str(m.poll['question']) : '');
  return `**Delete your message ${post.where ?? ''}:**\n${quote(said)}${files}`;
}

const letters = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
const SENT_WITHIN_MS = 30 * SECOND_MS; // a message's pieces and files are out this soon after it was recorded as sent
const PIECE_WORDS_MIN = 16; // letters: a shorter message has to be the text's end ("On it" is inside many a word)

// Every message `m` became: those whose ts is known, and in its thread the companion's own of that moment that hold its
// words (a long text's other pieces, a caption) or its files.
async function spotsOf(task: Task, m: Item): Promise<[string, string][]> {
  const spots: [string, string][] = [...(m.msgs ?? [])];
  const channel = spots[0]?.[0] ?? task.channel;
  const inThread = m.to === 'thread' || m.to === 'colleague';
  if (!inThread || !chat.history(channel)) return spots;
  const said = letters(m.text ?? '');
  const files = Boolean(m.attachments?.length);
  for (const x of (await chat.replies(channel, m.post?.thread ?? task.thread_ts)) ?? []) {
    const at = chat.sentAt(x);
    if (!x.me || x.deleted || at < m.at - SECOND_MS || at > m.updated + SENT_WITHIN_MS) continue;
    const start = letters(x.raw_text).slice(0, 40);
    const words = start.length >= PIECE_WORDS_MIN ? said.includes(start) : said.endsWith(start);
    const its = start ? words : files && x.files.length > 0;
    if (its && !spots.some(([c, ts]) => c === channel && ts === x.ts)) spots.push([channel, x.ts]);
  }
  return spots;
}

// Take back a message this task sent, everywhere it went.
async function applyDelete(task: Task, it: Item, post: Post): Promise<void> {
  const m = ledger.get(task, post.edit ?? '');
  const its = post.where ?? '';
  const spots = m ? await spotsOf(task, m) : [];
  const left: [string, string][] = [];
  for (const [channel, ts] of spots) if (!(await chat.del(channel, ts))) left.push([channel, ts]);
  if (!m || !spots.length || left.length) {
    if (m && spots.length) m.msgs = left; // what is still there, for another try
    const why = spots.length
      ? `${left.length} of ${spots.length} message(s) could not be deleted: ${chat.lastError() || 'the chat app refused'}`
      : 'it was not found in the chat (already deleted, or too old to find)';
    ledger.move(task, it, 'failed', `couldn't delete the message ${its}: ${why}`.slice(0, 300));
    return;
  }
  for (const [channel, ts] of spots) polls.withdraw(channel, ts);
  m.msgs = null;
  m.change = { deleted: true };
  await note({ ...(await conversations.aim(task, 'owner')), line: `:wastebasket: Deleted the message ${its}` });
  ledger.move(task, it, 'sent', `deleted the message ${its}`, { where: its });
  COMP.sent({
    source: 'post',
    task: keyOf(task),
    to: its,
    title: `Message deleted ${its}`,
    text: m.text ?? '',
    link: '',
    channel: post.channel ?? '',
    ts: null,
    thread: null,
  });
}

const forDays = (days: number): string => (days === 1 ? '1 day' : `${days} days`);

// Where a pinned message is, as words after "Pinned": ' in your own chat', ' in your chat with Alex'.
function pinSpot(where: string): string {
  if (where === 'to you') return ' in your own chat';
  if (where.startsWith('to ')) return ` in your chat with ${where.slice(3).replace(/ by DM$/, '')}`;
  return where.startsWith('in ') ? ` ${where}` : `: ${where}`;
}

function pinMd(task: Task, it: Item, post: Post): string {
  const days = Number(it.change?.['pin']);
  const verb = days ? `Pin for ${forDays(days)}` : 'Unpin';
  if (post.edit === 'replied') return `**${verb}: ${post.where ?? ''}**`;
  return `**${verb} your message${pinSpot(post.where ?? '')}:**\n${quote(ledger.get(task, post.edit ?? '')?.text ?? '')}`;
}

// Pin or unpin a message, everywhere it went.
async function applyPin(task: Task, it: Item, post: Post): Promise<void> {
  const days = Number(it.change?.['pin']);
  const its = post.where ?? '';
  const word = days ? 'pin' : 'unpin';
  for (const [channel, ts] of post.msgs ?? []) {
    if (await chat.pin(channel, ts, days, post.edit === 'replied')) continue;
    const why = chat.lastError() || 'the chat app refused';
    ledger.move(task, it, 'failed', `couldn't ${word} the message ${its}: ${why}`.slice(0, 300));
    return;
  }
  const done = `${days ? `Pinned for ${forDays(days)}` : 'Unpinned'}${pinSpot(its)}`;
  await note({ ...(await conversations.aim(task, 'owner')), line: `:pushpin: ${done}` });
  ledger.move(task, it, 'sent', done, { where: its });
  COMP.sent({
    source: 'post',
    task: keyOf(task),
    to: its,
    title: done,
    text: ledger.get(task, post.edit ?? '')?.text ?? '',
    link: '',
    channel: post.channel ?? '',
    ts: null,
    thread: null,
  });
}

// Change a message this task sent, everywhere it went.
async function applyEdit(task: Task, it: Item, post: Post): Promise<void> {
  const msgs = post.msgs ?? [];
  const text = post.text ?? '';
  try {
    // a message over one piece may have gone as several, and only the first is known: an edit would be half done
    if (!post.event && chars(ledger.get(task, post.edit ?? '')?.text ?? '') > PIECE_MAX) {
      throw new Error(
        `it is over ${PIECE_MAX} characters, so it may be several messages that can't be edited in place`,
      );
    }
    const look = { md: text, ...(post.event ? { event: post.event } : {}) };
    for (const [at, ts] of msgs) chat.must(await chat.update(at, ts, firstSentence(text, 200), look), 'the edit');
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
  if (edited) {
    edited.text = text;
    if (post.event) edited.post = { ...edited.post, event: post.event };
  }
  const [at, ts] = msgs[0] ?? ['', ''];
  const link = at && !chat.isDm(at) ? chat.permalink(at, ts) : '';
  await note({
    ...(await conversations.aim(task, 'owner')),
    line: `:pencil2: Edited the message ${post.where ?? ''}${link ? ` · [open](${link})` : ''}`,
  });
  ledger.move(task, it, 'sent', '', { where: post.where ?? '' });
  COMP.sent({
    source: 'post',
    task: keyOf(task),
    to: post.where ?? '',
    title: `Message edited ${post.where ?? ''}`,
    text,
    link: chat.messageLink(at, ts),
    channel: at,
    ts,
    thread: null,
  });
}

export function register(): void {
  grants.register();
  chat.onAction(
    'post_send',
    buttons.ownerAction((t, k, ts) => decide(t, k, true, ts)),
  );
  chat.onAction(
    'post_skip',
    buttons.ownerAction((t, k, ts) => decide(t, k, false, ts)),
  );
}
