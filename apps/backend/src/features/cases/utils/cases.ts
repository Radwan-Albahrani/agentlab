// Cases: every conversation someone other than the owner has with the companion, followed by the owner from two
// threads in their DM (machine.ts names the case's head, mode and threads; ledger.ts holds what was said).
// The copy (📋): under the case's head, a copy of the colleague's whole thread, message by message (mirror.ts), and
// nothing else. The private thread (🔒 You ↔ the companion): what only the owner sees and where they steer the agent.
// A colleague's turn ends with the owner. The owner's messages in the private thread (or in T3) are private turns; one
// written in the copy is moved to the private thread and taken as written there; what the owner writes in the
// colleague's thread is public and answered there. An errand has no copy: its thread is the owner's.
import { basename } from 'node:path';
import { stamp } from '@agentlab/platform/utils/time';
import { chat } from '@/features/channels/index.ts';
import { COMP, config, log } from '@/core/companion-config.ts';
import * as mirror from './mirror.ts';
import {
  attachments,
  keyOf,
  ledger,
  machine,
  prompts,
  save,
  state,
  tasking as tasks,
  type DmThread,
  type Item,
  type ItemData,
  type Json,
  type Message,
  type Queued,
  type Task,
  type ThreadMessage,
} from '@/features/tasks/index.ts';
import { bridgeClient as t3 } from '@/features/chats/index.ts';
import { firstSentence, noEmoji, quote } from '@agentlab/platform/chat/text';
import { pyStr as str } from '@agentlab/platform/utils/json';
import { say } from '@agentlab/platform/chat/when';

export const THINKING = ':seedling: thinking…';
export type Side = 'copy' | 'private';

// [channel, ts] of the case's private thread, or null (the owner's own task).
export function of(task: Task): [string, string] | null {
  const c = task.case;
  return c ? [c.private.ch, c.private.ts] : null;
}

// A colleague's group task without a case (config.FEATURES group_direct): what the owner reads about it is in a thread of
// its own in their private chat (ownerDm), not in the group.
function hasOwnerThread(task: Task): boolean {
  return !task.case && machine.isColleague(task) && !chat.isDm(task.channel);
}

// Where the owner reads about this task: its case's private thread; a colleague's group task without a case: its own
// thread in the owner's private chat, opened here on the first note; else the task's own thread.
export async function ownerPlace(task: Task): Promise<[string, string | null]> {
  if (hasOwnerThread(task)) return ownerDm(task);
  await tasks.ensureThread(task);
  return of(task) ?? [task.channel, task.thread_ts];
}

// A group conversation's own thread in the owner's private chat (Telegram: a new topic named after the conversation,
// not the group), opened on its first note there and reused for that conversation only; the chat itself when the app
// refuses a thread.
export async function ownerDm(task: Task): Promise<[string, string | null]> {
  const dm = chat.dmOwner(task.channel);
  if (task.owner_dm) return [dm, task.owner_dm];
  const title = firstSentence(noEmoji(task.title || ''), 120) || `${who(task)}'s conversation`;
  const where = chat.channelName(task.channel);
  const link = chat.permalink(task.channel, task.thread_ts);
  const md = `**${title}**${where ? ` · in ${where}` : ''}${link ? ` · [open](${link})` : ''}`;
  const [thread] = await chat.startThread(dm, title, title, { md });
  if (!thread) return [dm, null];
  task.owner_dm = thread;
  save();
  return [dm, thread];
}

// The task whose own thread in the owner's private chat this is (ownerDm).
export function ownedDm(ch: string, thread: string): Task | undefined {
  return Object.values(state.tasks).find((t) => t.owner_dm === thread && chat.dmOwner(t.channel) === ch);
}

export function who(task: Task): string {
  return chat.name(machine.party(task).user);
}

function copyMd(task: Task, ask: string, where: string): string {
  const link = chat.permalink(task.channel, task.thread_ts);
  return (
    `:clipboard: **${who(task)} ↔ ${config.NAME}** ${where} · live copy below` +
    (link ? ` · [open the original](${link})` : '') +
    `\n${quote(firstSentence(ask, 600))}`
  );
}

function privateMd(task: Task, ask: string, copy: readonly [string, string]): string {
  const link = chat.permalink(copy[0], copy[1]);
  const about = `${who(task)}'s request: "${firstSentence(ask, 140)}"`;
  return `:lock: **You ↔ ${config.NAME}** · about ${about}${link ? ` · [the copy](${link})` : ''}`;
}

// [copy, private] heads in the owner's DM; null when the app refused either head (the case does not open).
async function openThreads(
  task: Task,
  ask: string,
  where: string,
  card: string | null,
): Promise<[DmThread, DmThread] | null> {
  const dm = chat.dmOwner(task.channel);
  let copy: DmThread;
  if (card) {
    copy = { ch: dm, ts: card };
  } else {
    const md = copyMd(task, ask, where);
    const [ts] = await chat.startThread(
      dm,
      `📋 ${who(task)}`,
      `${who(task)} messaged ${config.NAME}: ${firstSentence(ask, 120)}`,
      { md },
    );
    if (!ts) {
      log.warn('case copy head not posted', keyOf(task));
      return null;
    }
    copy = { ch: dm, ts, md };
  }
  const md = privateMd(task, ask, [copy.ch, copy.ts]);
  const note = `${chat.replyHere(dm, 'Reply here')} to steer ${config.NAME}; ${who(task)} sees nothing of it`;
  const [ts] = await chat.startThread(dm, `🔒 ${who(task)}`, `You and ${config.NAME} about ${who(task)}'s request`, {
    md,
    note,
  });
  if (!ts) {
    log.warn('case private head not posted', keyOf(task));
    return null;
  }
  return [copy, { ch: dm, ts, md }];
}

// A new copy thread for the case, under a fresh head, with the whole thread copied in again; the old copy thread is
// deleted in the background. False when the case has no head of its own or the app refused the new head.
export async function rebuildCopy(task: Task): Promise<boolean> {
  const c = task.case;
  if (!c?.copy?.md) return false;
  const md = c.copy.md;
  const old: [string, string] = [c.copy.ch, c.copy.ts];
  const one = !machine.split(task);
  const [ts] = await chat.startThread(
    c.copy.ch,
    `📋 ${who(task)}`,
    `${who(task)} messaged ${config.NAME}: ${firstSentence(task.title, 120)}`,
    {
      md,
    },
  );
  if (!ts) {
    log.warn('case copy head not posted again', keyOf(task));
    return false;
  }
  c.copy = { ch: c.copy.ch, ts, md };
  if (one) c.private = { ...c.private, ts }; // an older case: its one thread was both; the new head is both, as before
  mirror.begin(task);
  await status(task);
  save();
  await mirror.startClearing(task, old[0], [old[1]]);
  await mirror.sync(task);
  return true;
}

// The owner's case for a colleague's new task: its copy (under a head of its own, or the requests channel's card) and
// its private thread, then the copy of the whole thread. earlier: the thread before the ask; files: the ask's own.
export async function openCase(
  task: Task,
  ask: string,
  where: string,
  card: string | null = null,
  earlier: readonly ThreadMessage[] = [],
  files: readonly Json[] = [],
): Promise<void> {
  const threads = await openThreads(task, ask, where, card);
  if (!threads) return;
  machine.openCase(task, card ? 'card' : 'own', threads[1], threads[0]);
  mirror.begin(task);
  ledger.muted(() => {
    for (const m of earlier) {
      if (!m.user || m.me || m.bot || m.ts === task.trigger_ts) continue;
      heard(task, m.user, m.raw_text, m.files, { ts: m.ts });
    }
  });
  heard(task, machine.party(task).user, ask, files, { first: true, ts: task.trigger_ts });
  await status(task);
  save();
  await mirror.sync(task);
}

// Anyone's message in a case's thread, tagged or not: the case follows the whole thread.
export function inThread(task: Task, msg: Message): void {
  if (task.case && msg.user && msg.user !== chat.botUser()) {
    heard(task, msg.user, msg.raw_text, msg.files, { ts: msg.ts });
    save();
  }
}

// A colleague talks in a task started without a case (a review they asked for): a shared case, from now on.
export async function openLate(task: Task, by: string, text: string): Promise<void> {
  machine.setParty(task, 'colleague', by);
  const threads = await openThreads(task, text, chat.via(task.channel), null);
  if (threads) {
    machine.openCase(task, 'own', threads[1], threads[0], 'shared');
    mirror.begin(task);
    await status(task);
  }
  save();
  if (threads) await mirror.sync(task);
}

const NOTES: Readonly<Record<string, string>> = {
  working: ':seedling: {me} is working on it',
  waiting_owner: ':hourglass_flowing_sand: Waiting for you: {n} in {talk}',
  waiting_answer: ':grey_question: {me} asked you something in {talk}',
  paused: ':double_vertical_bar: Paused for the usage limit',
  answered: ':white_check_mark: Answered at {t}',
  nothing_to_do: ':white_check_mark: Nothing to do · {t}',
  stopped: ':black_square_for_stop: Stopped at {t}',
  failed: ':x: Failed at {t}',
};

// The copy head's grey line, from the task's phase, pointing at the private thread (a head of its own only).
export async function status(task: Task): Promise<void> {
  const c = task.case;
  if (c?.head !== 'own' || !c.copy) return;
  const phase = task.phase ?? 'working';
  const n = ledger.pending(task).length;
  const link = machine.split(task) ? chat.permalink(c.private.ch, c.private.ts) : '';
  const talk = link ? `[🔒 You ↔ ${config.NAME}](${link})` : 'the thread';
  const template = NOTES[phase] ?? NOTES['working'] ?? '';
  let line = template
    .replace('{me}', config.NAME)
    .replace('{t}', say())
    .replace('{n}', `${n} item${n !== 1 ? 's' : ''}`)
    .replace('{talk}', talk);
  if (link && !template.includes('{talk}')) line += ` · talk to ${config.NAME} in ${talk}`;
  let md = c.copy.md;
  const s = task.summary;
  if (md && s) md += `\n\n**So far** _(summarized at ${s.count} messages)_\n${s.text}`;
  await chat.update(c.copy.ch, c.copy.ts, 'case', { md: md ?? null, note: line });
}

machine.onPhase(status);

// Post `md` where the owner follows the task.
export async function note(task: Task, md: string, text: string | null = null): Promise<void> {
  const [ch, ts] = await ownerPlace(task);
  await chat.post(ch, ts, text || firstSentence(noEmoji(md), 150) || 'Update', { md });
}

// `md` for the owner only: the case's private thread, the task's thread when it is the owner's DM, else the owner's
// DM with a link to the thread (never a thread others read).
async function tellOwner(task: Task, md: string): Promise<void> {
  const dm = chat.dmOwner(task.channel);
  if (of(task) || task.channel === dm) {
    await note(task, md);
    return;
  }
  const link = chat.permalink(task.channel, task.thread_ts);
  await chat.post(dm, null, firstSentence(noEmoji(md), 150) || 'Update', {
    md: md + (link ? ` · [the thread](${link})` : ''),
  });
}

// The task whose case thread (or a card waiting on the owner) is `threadTs` in `ch`, and which thread it is.
export function at(ch: string, threadTs: string): [Task, Side] | null {
  for (const task of Object.values(state.tasks)) {
    const c = task.case;
    if (!c || c.head === 'errand') continue;
    if (c.private.ch === ch && c.private.ts === threadTs) return [task, 'private'];
    if (c.copy?.ch === ch && c.copy.ts === threadTs) return [task, 'copy'];
    const it = ledger.onCard(task, threadTs);
    if (it?.card?.ch === ch) return [task, 'private'];
  }
  return null;
}

// The owner wrote in the copy: their words go to the private thread, as written there, and the copy keeps a marker.
export async function moved(task: Task, text: string, ts: string): Promise<void> {
  const c = task.case;
  if (!c?.copy) throw new Error('only a case with a copy has one to write in');
  const { copy, private: priv } = c;
  const shown = quote(chat.readable(text).trim().slice(0, 2900)) || '_(files only)_';
  await chat.post(priv.ch, priv.ts, 'You wrote in the copy', { md: `**You** (written in the copy):\n${shown}` });
  const link = chat.permalink(priv.ch, priv.ts);
  await chat.noteOnly(
    copy.ch,
    copy.ts,
    link ? `↪ moved to [🔒 You ↔ ${config.NAME}](${link})` : `↪ moved to 🔒 You ↔ ${config.NAME}`,
  );
  await chat.react(copy.ch, ts, 'leftwards_arrow_with_hook');
}

// A message in the task's thread or to the companion, into the ledger (its copy in the case is the mirror's). ts: its
// ts in the chat app, so each message is recorded once however it arrives.
export function heard(
  task: Task,
  by: string,
  text: string,
  files: readonly (Json | string)[] | null = [],
  opts: { private?: boolean; first?: boolean; ts?: string | null } = {},
): Item | null {
  const ts = opts.ts ?? null;
  if (ts && ledger.items(task).some((i) => i.kind === 'in' && i.ts === ts)) return null;
  const said = chat.readable(text).trim();
  const fields: ItemData = {
    by,
    label: chat.name(by),
    text: said,
    files: (files ?? []).map((f) => basename(typeof f === 'string' ? f : str(f['name']))),
  };
  if (opts.private) fields.private = true;
  if (opts.first) fields.first = true;
  if (ts !== null) fields.ts = ts;
  const it = ledger.add(task, 'in', null, fields);
  if (!opts.private) COMP.event('received', `${chat.name(by)} wrote`, { task: keyOf(task), detail: said });
  return it;
}

// Warnings into the case's private thread: what was said is in the copy, so this adds only what it can't show.
ledger.onChange(async (task, it) => {
  const { kind, state: st } = it;
  const why = it.note || 'no reason given';
  if (st === 'refused' && kind !== 'in' && kind !== 'final') {
    // the agent reads why in receipts.json and fixes it; the owner hears of it once per task
    const before = ledger
      .items(task)
      .some((i) => i !== it && i.state === 'refused' && i.kind !== 'in' && i.kind !== 'final');
    if (!before) await tellOwner(task, `${config.NAME} wrote an item it can fix and resend (it was told how): ${why}`);
    return;
  }
  if (st === 'refused' || st === 'failed' || st === 'lost') {
    const what =
      kind === 'in' ? 'A message' : kind === 'final' ? 'The reply' : `${config.NAME}'s ${kind.replaceAll('_', ' ')}`;
    const to = it.label ? ` to ${it.label}` : '';
    await tellOwner(task, `:warning: ${what}${to} was ${ledger.LABELS[st]}: ${why}`);
    return;
  }
  const behind = (it.attachments ?? []).filter((a) => a.state !== 'sent');
  if (kind === 'message' && st === 'sent' && behind.length && task.case) {
    const said = behind.map((a) => (a.note ? `${a.name} (${a.state}: ${a.note})` : a.name)).join(', ');
    await note(task, `:warning: ${config.NAME}'s message to ${it.label || who(task)} went without ${said}`);
  }
});

// The owner talks to the companion about a case: privately, answered in the case's private thread only.
export async function ask(task: Task, text: string, files: Json[] | null, ts: string): Promise<void> {
  const c = of(task);
  if (!c) return;
  if (machine.running(task)) {
    queue(task, { by: chat.owner(task.channel), text, files, ts });
    await chat.post(c[0], c[1], 'Queued', {
      md: `:hourglass_flowing_sand: ${config.NAME} is still answering ${who(task)}; it reads this next.`,
    });
    return;
  }
  const waiting = ledger.pending(task, 'approval');
  const owner = chat.name(chat.owner(task.channel));
  let msg = prompts.ownerPrivate(
    owner,
    who(task),
    prompts.outbox(task.outbox),
    chat.ask(text).trim(),
    waiting.at(-1)?.action ?? '',
  );
  const paths = await chat.download(files, `${task.channel}-${task.thread_ts.replaceAll('.', '')}`);
  if (paths.length) msg += `\n\nFiles (saved for you):\n${paths.map((p) => `- ${p}`).join('\n')}`;
  const rules = prompts.sendingUpdate(task.sending_rules, prompts.outbox(task.outbox), owner); // an old task, told once
  msg += rules;
  const res = await t3.send(task.thread, msg);
  if (!res.ok) {
    await chat.post(c[0], c[1], 'Could not ask', { md: `:warning: I couldn't pass that on: ${t3.replyText(res)}` });
    return;
  }
  await chat.react(c[0], ts, 'eyes');
  heard(task, chat.owner(task.channel), text, files, { private: true });
  COMP.event('private', `You asked ${config.NAME}`, { task: keyOf(task), detail: chat.ask(text).trim() });
  const now = stamp();
  machine.setAsking(task, false);
  machine.beginTurn(task, 'owner', 'case');
  Object.assign(task, {
    burst_start: now,
    step_from: now,
    ended: '',
    trigger_ts: ts,
    seen_ts: ts,
    quiet_since: 0,
    options: {},
    last_status: '',
    last_status_at: 0,
    ...(rules ? { sending_rules: prompts.sendingFingerprint() } : {}),
  });
  const line = await chat.noteOnly(c[0], c[1], THINKING);
  task.line = line ? { ch: c[0], ts: line, since: Date.now() } : null;
  save();
}

export function queue(task: Task, item: Queued): void {
  (task.queue ??= []).push(item);
  save();
}

// After a turn: the oldest message that waited for it, or null.
export function nextInLine(task: Task): Queued | null {
  return task.queue?.shift() ?? null;
}

// A ledger message for the colleague: into their thread at once, with its ready files. Refused (WhatsApp: their chat's
// window closed), it goes to the owner instead, with why.
export async function deliver(task: Task, it: Item): Promise<void> {
  const text = it.text ?? '';
  const title = firstSentence(noEmoji(text), 200);
  const ts = text ? await chat.post(task.channel, task.thread_ts, title, { md: text }) : null;
  if (text && !ts) {
    const why = chat.lastError() || `${chat.APP()} did not take the message`;
    const [ch, tts] = await ownerPlace(task);
    if (ch !== task.channel || tts !== task.thread_ts) {
      await chat.post(ch, tts, title, { md: text, note: `:no_entry: Not sent to ${who(task)}: ${why}` });
    }
    ledger.move(task, it, 'failed', why);
    return;
  }
  const cut = text ? chat.partial() : '';
  if (attachments.ready(it).length) await attachments.upload(it, [[task.channel, task.thread_ts]]);
  ledger.move(
    task,
    it,
    'sent',
    cut ? `${cut} (the first part is in the chat; not sent again)`.slice(0, 300) : '',
    text ? { apart: true } : {}, // the text went as messages, the files after: a failed upload lost only the files
  );
  if (cut) await warnPartly(task, cut);
  COMP.sent({
    source: 'message',
    task: keyOf(task),
    to: who(task),
    title: `Message to ${who(task)}`,
    text,
    files: attachments.sentNames(it),
    link: chat.messageLink(task.channel, ts),
  });
}

// A long text that stopped partway: the first part is in the chat and is never sent again; the owner is told how far it got.
export async function warnPartly(task: Task, how: string): Promise<void> {
  log.warn('a message went only partly:', task.thread, how);
  const [ch, thread] = await ownerPlace(task);
  await chat.noteOnly(ch, thread, `:warning: ${how}. What is out stays; the rest was not sent again.`);
}
