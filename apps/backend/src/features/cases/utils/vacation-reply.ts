// Vacation mode's reply to the person who wrote: the state it keeps (review.ts checks each draft), what
// stops a reply outright, and what it says (always marked as written on the owner's behalf, in the companion's own
// name). The reply itself goes through errands.sendToRequester like any errand's, so it is the outbox's send, recorded in
// the ledger.
import {
  VACATION_EVENTS,
  VACATION_FOLLOW_UP_MS,
  VACATION_NOTE,
  VACATION_OFF,
  VACATION_ON,
  VACATION_PLACES,
  VACATION_REPLY_GAP_MS,
  VACATION_UNTIL,
  VACATION_VIA,
  exclusionsFrom,
  hasMarker,
  markerLine,
  vacationActive,
  vacationOf,
  type Vacation,
} from '@agentlab/core/vacation-rules';
import { chat, slack } from '@/features/channels/index.ts';
import { COMP, config, log, ownerIn } from '@/core/companion-config.ts';
import * as cases from './cases.ts';
import {
  attachments,
  keyOf,
  ledger,
  machine,
  save,
  state,
  type Item,
  type Task,
  type VacationRecord,
} from '@/features/tasks/index.ts';
import { quote } from '@agentlab/platform/chat/text';

// What the ledger notes on a reply vacation mode sent without the owner's OK.
export const AUTO_NOTE = 'vacation mode: sent without your OK';

// A task vacation mode started says so in how it came (a stored fact, so a restart keeps it).
export const isVacation = (task: Task): boolean => task.audit?.via === VACATION_VIA;

// The ids of the channels the companion is in.
export const memberChannels = (): string[] =>
  chat
    .channels()
    .filter((c) => c.member)
    .map((c) => c.id);

// The allow-list an earlier release saved, when it is still saved (the upgrade has not run yet).
export function oldPlaces(): string[] | null {
  const saved = config.stored(VACATION_PLACES);
  return Array.isArray(saved) ? saved.filter((p): p is string => typeof p === 'string') : null;
}

// The places turned off: the saved exclusions, or until the upgrade runs what an earlier allow-list comes to.
function placesOff(): unknown {
  const old = oldPlaces();
  return old ? exclusionsFrom(old, memberChannels()) : config.setting(VACATION_OFF);
}

// The owner's settings as they are now.
export function current(): Vacation {
  return vacationOf(
    config.setting(VACATION_ON),
    config.setting(VACATION_UNTIL),
    config.setting(VACATION_NOTE),
    placesOff(),
  );
}

export const active = (now = Date.now()): boolean => vacationActive(current(), now);

// The day the person is back, in words ('' when no end date).
export function untilWord(): string {
  const until = current().until;
  return until === null ? '' : new Date(until).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

export function record(): VacationRecord {
  state.vacation ??= { pending: {}, replied: {}, active: false, since: 0, digest: 0, stats: {} };
  return state.vacation;
}

// One thing that happened, for the activity list (companion.db's events) and the next digest's counts.
export function event(
  kind: string,
  title: string,
  opts: { task?: string; to?: string; detail?: string; ok?: boolean } = {},
): void {
  COMP.event(kind, title, opts);
  const stats = record().stats;
  stats[kind] = (stats[kind] ?? 0) + 1;
  save();
}

// A conversation as vacation mode counts replies to it: the channel and its thread (a direct message is one).
export const convKey = (ch: string, thread: string | null, im: boolean): string =>
  `${ch} ${thread ?? (im ? 'dm' : '')}`;

const taskConv = (task: Task): string =>
  convKey(task.source_ch ?? '', task.source_thread ?? null, task.source_im ?? false);

// What the sender wrote, as the case holds it: every message of theirs, oldest first ('' when not found).
export function asked(task: Task): string {
  return ledger
    .items(task)
    .filter((i) => i.kind === 'in' && !i.private && i.by === task.party?.user)
    .map((i) => i.text ?? '')
    .filter(Boolean)
    .join('\n');
}

// What a card quotes of the messages: all of them, or the newest ones when they are long.
export function newest(text: string, limit: number): string {
  const t = text.replace(/[*_`#>]/g, '').trim();
  const all = Array.from(t);
  return all.length <= limit
    ? t
    : `…${all
        .slice(-(limit - 1))
        .join('')
        .trimStart()}`;
}

// The case a new message in this conversation joins: one vacation mode opened whose real reply has not gone yet. It is being
// drafted or checked, or its draft waits for the person (a holding reply may have gone). Once the real reply went (or was
// approved, or the person chose not to reply), a later message is its own follow-up.
export function openCase(conv: string): Task | null {
  for (const task of Object.values(state.tasks)) {
    if (!isVacation(task) || taskConv(task) !== conv || task.closed) continue;
    const replies = ledger.items(task).filter((i) => i.kind === 'message' && i.to === 'requester');
    if (replies.some((i) => ['approved', 'sent', 'rejected'].includes(i.state))) continue;
    if (machine.running(task) || replies.some((i) => ['received', 'awaiting_owner'].includes(i.state))) return task;
  }
  return null;
}

// The case of this conversation whose reply to this sender went within the last day: their next message is its follow-up
// (an older reply is a new topic). A plain away note's case has no agent chat (`task.thread` is empty): its follow-up
// is a new case that drafts a real reply.
export function repliedCase(conv: string, user: string): Task | null {
  const since = Date.now() - VACATION_FOLLOW_UP_MS;
  const found = Object.values(state.tasks).filter(
    (task) =>
      isVacation(task) &&
      taskConv(task) === conv &&
      task.party?.user === user &&
      ledger
        .items(task)
        .some((i) => i.kind === 'message' && i.to === 'requester' && i.state === 'sent' && i.updated >= since),
  );
  return found.at(-1) ?? null;
}

// A message the companion posted to a sender (the reply, the holding or waiting note) goes out as the person, so it
// would look like their own word: its ts (unique to the message) is kept to tell it apart.
export function own(ts: string): void {
  if (!ts) return;
  const rec = record();
  rec.own = [...(rec.own ?? []), ts].slice(-200);
  save();
}

// Whether a message of the person's user is one the companion posted: by the ts it recorded, else by the marker line
// every such message starts with.
export function isOwn(m: { ts: string; text: string }): boolean {
  return record().own?.includes(m.ts) === true || hasMarker(m.text);
}

// The text of the latest reply that went to the sender ('' when none).
export function replySent(task: Task): string {
  const sent = ledger.items(task).filter((i) => i.kind === 'message' && i.to === 'requester' && i.state === 'sent');
  return sent.at(-1)?.text ?? '';
}

// The sender wrote again after the reply went: what is drafted now is a new round of the case, with its own one reply.
export function startRound(task: Task): void {
  (record().followed ??= {})[keyOf(task)] = ledger.items(task).length;
  save();
}

// The ledger items of the case's current round: all of them, or those after its latest follow-up came in.
const inRound = (task: Task): Item[] => ledger.items(task).slice(record().followed?.[keyOf(task)] ?? 0);

// The draft under review, or one the agent has handed in and not yet checked, is withdrawn: a newer message makes it stale.
// (A draft waiting on the person is replaced by errands.replaceWaiting.)
export function withdrawDraft(task: Task): void {
  const rec = record();
  for (const [k, r] of Object.entries(rec.reviews ?? {})) if (r.task === keyOf(task)) delete rec.reviews?.[k];
  for (const it of ledger.items(task)) {
    if (it.kind === 'message' && it.to === 'requester' && it.state === 'received') {
      ledger.move(task, it, 'replaced', 'a newer message from the sender joined the case');
    }
  }
  save();
}

// Where it came from, in words.
export function whereOf(task: Task): string {
  return task.source_im ? 'in a direct message' : `in ${chat.channelRef(task.source_ch ?? '')}`;
}

// Why no reply may go to this sender at all, whatever it says ('' when one may): the person's own rules, which the
// check cannot change. The draft's own words are checked apart (textProblems). `held`: a holding reply already went to this
// message, which is no reason to hold the real one back.
export async function stopReason(task: Task, held = false): Promise<string> {
  if (!active()) return 'vacation mode ended before it could go';
  const last = record().replied[taskConv(task)] ?? 0;
  // the gap keeps a second case out of a conversation just answered: a case's own follow-up is not one
  const followUp = record().followed?.[keyOf(task)] !== undefined;
  if (!held && !followUp && Date.now() - last < VACATION_REPLY_GAP_MS)
    return 'it answered this conversation a moment ago';
  if (inRound(task).some((i) => i.kind === 'message' && i.to === 'requester' && i.state === 'sent')) {
    return 'one reply to this message already went';
  }
  if (!(await teamMember(task))) return 'the sender is outside the team';
  return '';
}

// review.ts starts a check the moment a draft is handed in (set by it), so nothing waits for the next pass.
let onBegun: (k: string) => void = () => undefined;
export function whenBegun(fn: (k: string) => void): void {
  onBegun = fn;
}

// The reply is one the owner asked for: they told the agent in T3, or wrote in the case's thread. Their own rules (the
// gap, the team, the end of vacation mode) are for what goes without them, so they never stop it.
export const askedByOwner = (task: Task): boolean => ['t3', 'owner'].includes(machine.turn(task).by ?? '');

// The agent's draft goes to its check: the item stays received while review.ts makes it, and is approved only when it is
// done. A second draft for a message that has one under review, or one sent, is refused (unless the owner asked for it);
// the same draft again (a restart takes the item up once more) is the same review.
export function begin(task: Task, it: Item): void {
  const rec = record();
  const k = `${keyOf(task)}|${it.id}`;
  if (rec.reviews?.[k]) return;
  const byOwner = askedByOwner(task);
  const taken = Object.values(rec.reviews ?? {}).some((r) => r.task === keyOf(task));
  const answered = (i: Item): boolean =>
    i.id !== it.id && i.to === 'requester' && ['approved', 'sent', 'awaiting_owner'].includes(i.state);
  if (!byOwner && (taken || inRound(task).some(answered))) {
    ledger.move(task, it, 'refused', 'one reply to this message is already under review, sent or waiting for you');
    return;
  }
  attachments.settle(it, 'withhold', 'a reply for the person carries no files'); // text only goes
  const lines = rec.context?.[keyOf(task)] ?? [];
  delete rec.context?.[keyOf(task)];
  const tiers = rec.tiers?.[keyOf(task)] ?? [];
  delete rec.tiers?.[keyOf(task)];
  (rec.reviews ??= {})[k] = {
    task: keyOf(task),
    item: it.id,
    draft: it.text ?? '',
    round: 0,
    deep: false,
    held: wasHeld(task),
    byOwner,
    tries: 0,
    notBefore: 0,
    notes: [],
    limited: false,
    context: lines,
    tiers: [...tiers, 'draft: standard tier'],
  };
  save();
  onBegun(k);
}

// How long a case took from its message to now, written for the case and logged ('' when its arrival is not known).
export function took(task: Task, what: string): string {
  const at = record().arrived?.[keyOf(task)];
  if (at === undefined) return '';
  const ms = Date.now() - at;
  log.info('vacation latency', keyOf(task), what, `${Math.round(ms / 1000)} s`);
  return `${Math.round(ms / 1000)} s from their message to ${what}`;
}

// The case is answered (or left alone): its arrival need not be kept.
export function answered(task: Task): void {
  if (record().arrived) delete record().arrived?.[keyOf(task)];
  save();
}

// Not a bot, deactivated, guest or Slack Connect user (the sender of a reply that goes unseen is one of the team).
async function teamMember(task: Task): Promise<boolean> {
  const uid = task.party?.user ?? '';
  try {
    const res = await slack().client.users.info({ user: uid });
    const u = (res.user ?? {}) as Record<string, unknown>;
    return !(u['is_bot'] || u['deleted'] || u['is_restricted'] || u['is_ultra_restricted']);
  } catch {
    return false;
  }
}

// What goes to the sender: the marker, what they asked (so the reply is understood where it lands) and the reply.
export function frame(task: Task, text: string): string {
  const owner = chat.name(ownerIn('slack'));
  const said = asked(task);
  const link = task.source ?? '';
  const context = said ? `${quote(newest(said, 200))}${link ? `\n<${link}|your message>` : ''}\n\n` : '';
  return `${markerLine(owner)}\n${context}${text.trim()}`;
}

// A reply went: it counts against this conversation's gap, and is one of the day's sent replies.
export function sent(task: Task, it: Item): void {
  record().replied[taskConv(task)] = Date.now();
  forgetHolding(task);
  save();
  const who = cases.who(task);
  event(VACATION_EVENTS.sent, `Replied to ${who}`, { task: keyOf(task), to: who, detail: it.text ?? '' });
}

// The holding reply went: it counts against this conversation's gap too, and the case remembers the sender was told, so
// a later draft of it is not held by the gap and the sender is not told twice.
export function holdingSent(task: Task): void {
  record().replied[taskConv(task)] = Date.now();
  (record().holding ??= {})[keyOf(task)] = true;
  save();
}

// The sender of this case was already told it was passed on.
export const wasHeld = (task: Task): boolean => record().holding?.[keyOf(task)] === true;

// The case ended (its reply went, the person chose not to reply, it failed or was stopped): nothing more is drafted for it.
// Not `answered`: that runs while the case still waits for the person, right after its holding reply.
export function forgetHolding(task: Task): void {
  if (record().holding) delete record().holding?.[keyOf(task)];
  save();
}

// The person chose not to reply (or to write the reply themselves, which is `sent`).
export function declined(task: Task): void {
  forgetHolding(task);
  const who = cases.who(task);
  event(VACATION_EVENTS.skipped, `Left alone: ${who}`, {
    task: keyOf(task),
    to: who,
    detail: JSON.stringify({ why: 'you chose not to reply' }),
  });
}

// The reply a person is writing instead of the draft (Edit on the card): its item id, '' when none.
export const editing = (task: Task): string => record().editing?.[keyOf(task)] ?? '';

export function startEditing(task: Task, itemId: string): void {
  (record().editing ??= {})[keyOf(task)] = itemId;
  save();
}

export function doneEditing(task: Task): void {
  if (record().editing) delete record().editing?.[keyOf(task)];
  save();
}

// A reply that could not be sent.
export function failed(task: Task, why: string): void {
  forgetHolding(task);
  event(VACATION_EVENTS.failed, `Could not reply to ${cases.who(task)}`, {
    task: keyOf(task),
    to: cases.who(task),
    detail: why,
    ok: false,
  });
}
