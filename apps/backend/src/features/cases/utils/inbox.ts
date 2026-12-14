// The requests channel (a hub setting): colleagues post asks there, the owner approves or declines each in their DM.
//
// An approved ask runs as the colleague's task in its thread (a pull request link: a review they follow); a declined
// one is told so. The card is the ask's case (see cases.ts): while it is pending the owner's replies under it go to the
// colleague; once taken on they are the owner talking to the companion, privately.
import { chat } from '@/features/channels/index.ts';
import { COMP, dryRun, isOwner, log } from '@/core/companion-config.ts';
import { notices } from '@/features/outbox/index.ts';
import * as requests from './requests.ts';
import { reviewing as reviews } from '@/features/reviews/index.ts';
import {
  moveAsk,
  buttons,
  key,
  later,
  machine,
  save,
  state,
  tasking as tasks,
  type Ask,
  type Button,
  type Message,
} from '@/features/tasks/index.ts';
import { threadCase } from './thread.ts';
import { firstSentence, quote } from '@agentlab/platform/chat/text';

export function asks(): Record<string, Ask> {
  state.inbox ??= {};
  return state.inbox;
}

// May this person ask here: on Slack a full member of the workspace (no guests or bots); elsewhere anyone in the
// requests group (the owner picks who is in it).
async function member(user: string): Promise<boolean> {
  return chat.slackTransport(user) ? requests.teamMember(user) : true;
}

// Handle a message in the requests channel; false leaves it to the usual routing.
// Only tags count, top level or in a thread: people discuss things there too.
export function route(msg: Message): boolean {
  const { channel: ch, ts, user, thread: thr } = msg;
  if (!user || isOwner(user) || dryRun()) return false;
  if (!msg.mentioned) return true;
  if (!thr) {
    later('an ask', async () => {
      if (await member(user)) await ask(msg);
    });
    return true;
  }
  const task = threadCase(ch, thr);
  if (task && machine.isColleague(task) && machine.party(task).user === user) {
    later('their follow-up', () =>
      tasks.followUp(task, msg.raw_text, msg.files.length ? msg.files : null, ts, 'thread', user),
    );
    return true;
  }
  const a = asks()[key(ch, thr)];
  if (a?.user === user && a.status === 'pending') {
    later('more to an ask', () => added(a, msg.raw_text));
    return true;
  }
  return false;
}

export async function ask(msg: Message): Promise<void> {
  const ch = msg.channel;
  const ts = msg.ts;
  const user = msg.user ?? '';
  const text = chat.ask(msg.raw_text).trim();
  const who = chat.name(user);
  const owner = chat.name(chat.owner(ch));
  const link = chat.permalink(ch, ts);
  const [dm] = await notices.place('approval', null, ch, notices.about(ch, 'task', user, '', text));
  const [card] = await chat.startThread(dm, `📥 ${who}`, `${who} asked: ${firstSentence(text, 120)}`, {
    md: `:inbox_tray: **${who}** asked in ${chat.channelRef(ch)}${link ? ` · [open](${link})` : ''}\n${quote(text)}`,
  });
  if (!card) {
    await chat.post(ch, ts, 'Not sent', { md: `:warning: I couldn't pass this on to ${owner}. Try again later.` });
    return;
  }
  const a: Ask = { ch, ts, user, name: who, text, card, dm, status: 'pending' };
  asks()[key(ch, ts)] = a;
  await show(a);
  await chat.react(ch, ts, 'hourglass_flowing_sand');
  a.ack = await chat.noteOnly(ch, ts, `:hourglass_flowing_sand: Sent to ${owner} for approval. I will reply here.`);
  save();
  log.info('request from', user, 'in', ch);
  COMP.event('noticed', `${who} asked: ${firstSentence(text, 80)}`, { detail: 'waiting for your approval' });
}

// The owner's DM its card is in (an ask recorded before cards could move: the requests channel's app).
function dmOf(a: Ask): string {
  return a.dm || notices.dm(a.ch ?? '');
}

// The owner's card: the ask with Approve / Decline while pending, its outcome after.
async function show(a: Ask): Promise<void> {
  const ch = a.ch ?? '';
  const head = `:inbox_tray: **${a.name ?? ''}** asked in ${chat.channelRef(ch)}\n${quote(a.text ?? '')}`;
  const k = key(ch, a.ts ?? '');
  const card = a.card ?? '';
  if (a.status === 'pending') {
    const note = `${chat.replyHere(dmOf(a), 'Reply in this thread')} to message them.`;
    const items: Button[] = [
      ['inbox_approve', 'Approve', k, 'primary'],
      ['inbox_decline', 'Decline', k, 'danger'],
    ];
    await chat.update(dmOf(a), card, `${a.name ?? ''} asked`, { md: head, note, buttons: items });
    return;
  }
  const approved = a.status === 'approved';
  const note = approved ? ':white_check_mark: Approved: working on it in their thread' : ':no_entry_sign: Declined';
  const tail = approved
    ? ' · this thread is the copy of theirs; talk to me about it in 🔒 below, they see nothing of it'
    : '';
  await chat.update(dmOf(a), card, `${a.name ?? ''} asked`, { md: head, note: note + tail });
}

// The colleague added to a pending ask: it joins the ask, and the owner sees it under the card.
async function added(a: Ask, text: string): Promise<void> {
  const more = chat.ask(text).trim();
  if (!more) return;
  a.text = `${a.text ?? ''}\n${more}`;
  save();
  await show(a);
  await chat.post(dmOf(a), a.card ?? null, `${a.name ?? ''} added: ${more.slice(0, 100)}`, {
    md: `**${a.name ?? ''}** added:\n${quote(more)}`,
  });
}

export async function decide(k: string, approve: boolean): Promise<void> {
  const a = asks()[k];
  if (a?.status !== 'pending') return;
  a.status = moveAsk(a.status, { type: approve ? 'approve' : 'decline' }); // before any await: a second tap finds it decided
  save();
  await show(a);
  const ch = a.ch ?? '';
  const ts = a.ts ?? '';
  const text = a.text ?? '';
  await chat.react(ch, ts, 'hourglass_flowing_sand', true);
  const owner = chat.name(chat.owner(ch));
  if (!approve) {
    const said = `${owner} declined this request.`;
    const posted = await chat.post(ch, ts, 'Declined', { md: `:no_entry_sign: ${said}` });
    COMP.sent({
      source: 'message',
      to: a.name ?? '',
      title: `Declined the request of ${a.name ?? ''}`,
      text: said,
      link: chat.messageLink(ch, posted),
      ok: posted !== null,
    });
    return;
  }
  await chat.noteOnly(ch, ts, `:white_check_mark: ${owner} approved this. Starting now.`);
  const via = `in the requests channel #${chat.channelName(ch)}`;
  const user = a.user ?? '';
  if (!(await reviews.fromSlack(ch, ts, ts, text, { by: user, anyWords: true, approvedBy: chat.owner(ch), via }))) {
    // its card holds the case's copy, unless the card went to another app than the case's (notices.place)
    const card = dmOf(a) === notices.dm(ch) ? (a.card ?? true) : true;
    await tasks.start(ch, ts, ts, text, null, user, card, via);
  }
}

// The ask whose card is this message in the owner's DM, or null.
export function cardOf(channel: string, threadTs: string): Ask | null {
  return Object.values(asks()).find((a) => a.card === threadTs && dmOf(a) === channel) ?? null;
}

// The owner's reply under an ask's card, passed on to the colleague's thread.
export async function relay(a: Ask, text: string, ts: string): Promise<void> {
  const said = chat.readable(text).trim();
  const ch = a.ch ?? '';
  const owner = chat.name(chat.owner(ch));
  if (said && (await chat.post(ch, a.ts ?? null, `${owner}: ${said.slice(0, 100)}`, { md: `**${owner}:** ${said}` }))) {
    await chat.react(dmOf(a), ts, 'white_check_mark');
  }
}

export function register(): void {
  chat.onAction(
    'inbox_approve',
    buttons.ownerOnly((a) => decide(a.value, true)),
  );
  chat.onAction(
    'inbox_decline',
    buttons.ownerOnly((a) => decide(a.value, false)),
  );
}
