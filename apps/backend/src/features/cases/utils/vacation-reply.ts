// Vacation mode's reply to the person who wrote: whether it may go without the owner's OK, what it says (always marked as
// written on the owner's behalf, in the companion's own name) and the owner told after it went. The reply itself goes
// through errands.sendToRequester like any errand's, so it is the outbox's send, recorded in the ledger.
import {
  VACATION_AUTO_MAX_CHARS,
  VACATION_EVENTS,
  VACATION_NOTE,
  VACATION_ON,
  VACATION_PLACES,
  VACATION_REPLY_GAP_MS,
  VACATION_UNTIL,
  VACATION_VIA,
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
  save,
  state,
  type Item,
  type Task,
  type VacationRecord,
} from '@/features/tasks/index.ts';
import { firstSentence, quote } from '@agentlab/platform/chat/text';
import { errorText } from '@agentlab/platform/utils/text';

// What the ledger notes on a reply vacation mode sent without the owner's OK.
export const AUTO_NOTE = 'vacation mode: safe to send without your OK';

// A task vacation mode started says so in how it came (a stored fact, so a restart keeps it).
export const isVacation = (task: Task): boolean => task.audit?.via === VACATION_VIA;

// The owner's settings as they are now.
export function current(): Vacation {
  return vacationOf(
    config.setting(VACATION_ON),
    config.setting(VACATION_UNTIL),
    config.setting(VACATION_NOTE),
    config.setting(VACATION_PLACES),
  );
}

export const active = (now = Date.now()): boolean => vacationActive(current(), now);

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

// What the person asked, as the case holds it ('' when not found).
export function asked(task: Task): string {
  return ledger.items(task).find((i) => i.kind === 'in')?.text ?? '';
}

// Where it came from, in words.
export function whereOf(task: Task): string {
  return task.source_im ? 'in a direct message' : `in ${chat.channelRef(task.source_ch ?? '')}`;
}

// Why this reply must wait for the owner's OK, or '' when it may go. The agent's own call ("safe") is only the first
// condition: the rest are checks the code makes whatever the agent said.
export async function blocked(task: Task, it: Item): Promise<string> {
  const text = it.text ?? '';
  if (it.safe !== true) return it.details || 'the draft is not one to send unseen';
  if (!active()) return 'vacation mode ended before it could go';
  if (attachments.ready(it).length || (it.files ?? []).length) return 'it carries files';
  if (text.length > VACATION_AUTO_MAX_CHARS) return 'it is long';
  // a reference to another conversation could carry its content over
  if (/<#[CG][A-Z0-9]+|slack\.com\/archives\//i.test(text)) return 'it points at another conversation';
  const last = record().replied[taskConv(task)] ?? 0;
  if (Date.now() - last < VACATION_REPLY_GAP_MS) return 'it answered this conversation a moment ago';
  if (ledger.items(task).some((i) => i.kind === 'message' && i.to === 'requester' && i.state === 'sent')) {
    return 'one reply to this message already went';
  }
  if (!(await teamMember(task))) return 'the sender is outside the team';
  return '';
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
  const context = said ? `${quote(firstSentence(said, 200))}${link ? `\n<${link}|your message>` : ''}\n\n` : '';
  return `${markerLine(owner)}\n${context}${text.trim()}`;
}

// A reply went: it counts against this conversation's gap, and the owner is told what was said, to whom and where.
export async function sent(task: Task, it: Item): Promise<void> {
  record().replied[taskConv(task)] = Date.now();
  save();
  const who = cases.who(task);
  const where = whereOf(task);
  const text = it.text ?? '';
  event(VACATION_EVENTS.sent, `Replied to ${who}`, { task: keyOf(task), to: who, detail: text });
  // a draft the owner sent themselves needs no telling
  if (!it.history.some(([state, , note]) => state === 'approved' && note.startsWith(AUTO_NOTE))) return;
  const link = chat.permalink(task.channel, task.thread_ts);
  const md =
    `:herb: **Replied for you** to **${who}** ${where}\n**They asked:**\n${quote(firstSentence(asked(task), 300))}\n` +
    `**${config.NAME} said:**\n${quote(firstSentence(text, 500))}` +
    (link ? `\n<${link}|Open the case>` : '');
  try {
    await chat.post(slack().dmOwner(), null, `Replied for you to ${who}`, { md });
  } catch (error) {
    log.warn('vacation: telling the owner failed:', errorText(error));
  }
}

// A reply that could not be sent, or that waits for the owner's OK.
export function failed(task: Task, why: string): void {
  event(VACATION_EVENTS.failed, `Could not reply to ${cases.who(task)}`, {
    task: keyOf(task),
    to: cases.who(task),
    detail: why,
    ok: false,
  });
}

// The owner chose not to send a draft.
export function declined(task: Task): void {
  event(VACATION_EVENTS.skipped, `Left alone: ${cases.who(task)}`, {
    task: keyOf(task),
    to: cases.who(task),
    detail: JSON.stringify({ why: 'you chose not to send the draft' }),
  });
}

export function waiting(task: Task, it: Item, why: string): void {
  event(VACATION_EVENTS.waiting, `Waiting for you: a reply to ${cases.who(task)}`, {
    task: keyOf(task),
    to: cases.who(task),
    detail: JSON.stringify({ text: it.text ?? '', why }),
  });
}
