// Vacation mode's review of a draft: the person wants to be off the loop, so every draft the agent writes is read by an
// advisor (the strongest tier of the agent's provider) before it goes. The advisor approves it (it goes, unseen), or writes
// a better one for a second look; it escalates only a matter the person alone may answer (a commitment, money, a
// contract, HR, legal, a security incident, something personal). An escalated matter, or a draft still not approved at the
// second look, gets a holding reply at once (the person is away and it was passed to them, nothing of the matter), and the
// person is asked in Slack and in Needs you, one decision: Send as is, Edit or Don't reply; the real reply follows in the
// same place. A look that meets the provider's usage limit waits for its reset and carries on, and one the agent could not
// make is made again; neither fails. Each review is kept in the vacation record (so a restart carries on), the draft and
// what the advisor said are kept in the case, and the owner is told in their DM what went and why.
//
// Slack-only (the reply goes to a Slack sender).
import {
  VACATION_AFTER_RESET_MS,
  VACATION_EVENTS,
  VACATION_REVIEW_RETRY_MS,
  VACATION_REVIEW_ROUNDS,
  VACATION_REVIEW_TRIES,
  VACATION_UNKNOWN_RESET_MS,
  awayText,
  holdingText,
  parseVerdict,
  textProblems,
} from '@agentlab/core/vacation-rules';
import { chat, slack } from '@/features/channels/index.ts';
import { config, log, ownerIn } from '@/core/companion-config.ts';
import { bridgeClient as t3 } from '@/features/chats/index.ts';
import * as cases from './cases.ts';
import * as errands from './errands.ts';
import * as vacationReply from './vacation-reply.ts';
import { AUTO_NOTE, asked, current, event, record, stopReason, whereOf } from './vacation-reply.ts';
import {
  keyOf,
  ledger,
  machine,
  prompts,
  save,
  state,
  type Item,
  type Task,
  type VacationReview,
} from '@/features/tasks/index.ts';
import { say } from '@agentlab/platform/chat/when';
import { firstSentence, quote } from '@agentlab/platform/chat/text';
import { errorText } from '@agentlab/platform/utils/text';

// The reviews being looked at now, so a pass never starts a second look at one.
const looking = new Set<string>();

// The day the person is back, in words ('' when no end date).
function untilWord(): string {
  const until = current().until;
  return until === null ? '' : new Date(until).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

// Every pass: the reviews whose time has come get their next look.
export function tick(later: (what: string, fn: () => Promise<void>) => void): void {
  const now = Date.now();
  for (const [k, r] of Object.entries(record().reviews ?? {})) {
    if (r.notBefore > now || looking.has(k)) continue;
    looking.add(k);
    later('vacation review', async () => {
      try {
        await look(k);
      } finally {
        looking.delete(k);
      }
    });
  }
}

function theItem(r: VacationReview): [Task, Item] | null {
  const task = state.tasks[r.task];
  const it = task ? ledger.get(task, r.item) : undefined;
  return task && it?.state === 'received' ? [task, it] : null;
}

// One look at a review: the advisor's verdict, then approved (it goes), revised (the next look), escalated (the person is
// asked), waiting (a limit or the agent away) or stopped (a rule of the person's).
export async function look(k: string): Promise<void> {
  const r = record().reviews?.[k];
  if (!r) return;
  const found = theItem(r);
  if (!found) {
    delete record().reviews?.[k];
    save();
    return;
  }
  const [task, it] = found;
  const stop = await stopReason(task);
  if (stop) return stopped(k, task, it, stop);
  const note = (text: string): void => {
    r.notes.push(text);
    save();
  };
  const owner = chat.name(ownerIn('slack'));
  const res = await t3.triage(
    prompts.vacationAdvice({
      who: cases.who(task),
      owner,
      where: whereOf(task).replace(/^in /, ''),
      until: untilWord() ? `until ${untilWord()}` : '',
      note: current().note,
      asked: asked(task),
      lines: r.context,
      draft: r.draft,
      agentNotes: it.details ?? '',
      agentUnsure: it.safe === false,
      problems: textProblems(r.draft),
      round: r.round + 1,
      rounds: VACATION_REVIEW_ROUNDS,
    }),
    'deep',
    'highest',
  );
  if (res.limited) {
    const first = !r.limited;
    r.limited = true;
    r.notBefore = (res.limited.resetsAt ?? Date.now() + VACATION_UNKNOWN_RESET_MS) + VACATION_AFTER_RESET_MS;
    save();
    log.info('vacation review waits for the usage limit', k, r.notBefore);
    if (first) {
      const when = res.limited.resetsAt ? say(res.limited.resetsAt, 'near') : 'the limit resets';
      await chat.post(task.channel, task.thread_ts, 'Waiting for usage', {
        md: `:double_vertical_bar: Out of usage until ${when}: the advisor reads the draft then, and the reply goes after.`,
      });
    }
    return;
  }
  r.limited = false;
  if (!res.ok) {
    r.tries += 1;
    log.warn('vacation review: no look', res.error);
    if (r.tries >= VACATION_REVIEW_TRIES)
      return escalate(k, task, it, `the advisor could not be reached (${res.error})`);
    r.notBefore = Date.now() + VACATION_REVIEW_RETRY_MS;
    save();
    return;
  }
  r.round += 1;
  const verdict = parseVerdict(res.text);
  if (verdict?.verdict === 'escalate') {
    note(`Look ${r.round}: escalate. ${verdict.why}`);
    return escalate(k, task, it, verdict.why || 'the advisor could not make it safe');
  }
  if (verdict?.verdict === 'approve') {
    const problems = textProblems(r.draft);
    note(`Look ${r.round}: approved${problems.length ? `, but ${problems.join(' and ')}` : ''}. ${verdict.why}`);
    if (!problems.length) return approve(k, task, it);
  } else if (verdict?.verdict === 'revise') {
    note(`Look ${r.round}: revised. ${verdict.why}`);
    r.draft = verdict.text;
  } else {
    note(`Look ${r.round}: no usable verdict.`);
  }
  if (r.round >= VACATION_REVIEW_ROUNDS) return escalate(k, task, it, 'the advisor did not approve it in time');
  save();
  return look(k); // the next look, at once: a revised draft is read again
}

// What the case keeps of a review: the agent's draft, each look, and what went.
function record_(r: VacationReview, sentText: string, how: string): string {
  const advisor = `advisor: deep tier, ${r.round} look${r.round === 1 ? '' : 's'}`;
  return (
    `**Advisor review** · ${how}\n**Draft:**\n${quote(r.first)}\n` +
    (r.notes.length ? `${r.notes.map((n) => `- ${n}`).join('\n')}\n` : '') +
    `**Tiers:** ${[...r.tiers, advisor].join(' · ')}\n` +
    (sentText ? `**Sent:**\n${quote(sentText)}` : '')
  );
}

// A note in the case, kept in its ledger and shown in its thread.
async function caseNote(task: Task, md: string): Promise<void> {
  ledger.add(task, 'final', 'silent', { to: 'thread', text: md.slice(0, 3000) });
  try {
    await chat.post(task.channel, task.thread_ts, 'Advisor review', { md });
  } catch (error) {
    log.warn('vacation: the review note failed:', errorText(error));
  }
}

const keep = (task: Task, r: VacationReview, sentText: string, how: string): Promise<void> =>
  caseNote(task, record_(r, sentText, how));

async function tellOwner(task: Task, md: string, title: string): Promise<void> {
  try {
    const link = chat.permalink(task.channel, task.thread_ts);
    await chat.post(slack().dmOwner(), null, title, { md: `${md}${link ? `\n<${link}|Open the case>` : ''}` });
  } catch (error) {
    log.warn('vacation: telling the owner failed:', errorText(error));
  }
}

// The advisor approved: the draft goes as it stands, and the owner is told.
async function approve(k: string, task: Task, it: Item): Promise<void> {
  const r = record().reviews?.[k];
  if (!r) return;
  const how =
    r.round === 1
      ? 'approved at the first look'
      : `approved at look ${r.round}, after ${r.round - 1} revision${r.round === 2 ? '' : 's'}`;
  delete record().reviews?.[k];
  ledger.move(task, it, 'approved', `${AUTO_NOTE}: ${how}`, { text: r.draft });
  save();
  await errands.sendToRequester(task, it);
  const who = cases.who(task);
  await keep(task, r, r.draft, how);
  if (it.state !== 'sent') return;
  await tellOwner(
    task,
    `:herb: **Replied for you** to **${who}** ${whereOf(task)}\n**They asked:**\n${quote(firstSentence(asked(task), 300))}\n` +
      `**${config.NAME} said:**\n${quote(firstSentence(r.draft, 500))}\n_Advisor: ${how}._`,
    `Replied for you to ${who}`,
  );
}

// Only the person can answer: the sender gets a holding reply at once, and the person is asked (one decision, in the case's
// thread in their DM and in Needs you) with the draft and why. Nothing of the matter or the draft goes to the sender.
async function escalate(k: string, task: Task, it: Item, why: string): Promise<void> {
  const r = record().reviews?.[k];
  if (!r) return;
  delete record().reviews?.[k];
  const who = cases.who(task);
  const holding = holdingText(chat.name(ownerIn('slack')), untilWord());
  const landed = await errands.postToRequester(task, vacationReply.frame(task, holding));
  if (landed) vacationReply.holdingSent(task);
  const md =
    `:herb: **${who}** ${whereOf(task)} needs an answer only you can give.\n` +
    `**They asked:**\n${quote(firstSentence(asked(task), 500))}\n` +
    `**${config.NAME}'s draft:**\n${quote(firstSentence(r.draft, 1500))}\n**Why it is yours:** ${why}\n` +
    (landed
      ? `They were told you are away and it was passed to you.`
      : `:warning: ${config.NAME} could not tell them you are away (it is not in the channel).`);
  try {
    await errands.askOwnerReply(task, it, md, r.draft);
  } catch (error) {
    log.warn('vacation: the question to the owner failed:', errorText(error));
    ledger.move(task, it, 'failed', `could not ask you: ${errorText(error)}`.slice(0, 300));
    save();
    vacationReply.failed(task, 'the question to the person could not be posted');
    return;
  }
  save();
  event(VACATION_EVENTS.holding, `Asked you about ${who}`, {
    task: keyOf(task),
    to: who,
    detail: JSON.stringify({ text: landed ? holding : '', why, draft: r.draft }),
  });
  await keep(task, r, '', `asked you: ${why}`);
  await tellOwner(
    task,
    `:herb: **${who}** needs your answer (${why}). Send as is, Edit or Don't reply, here or in Needs you.`,
    `Your answer is needed for ${who}`,
  );
}

// A rule of the person's says no reply goes (vacation ended, one went a moment ago, a sender outside the team): nothing is
// sent; the draft stays in the case.
async function stopped(k: string, task: Task, it: Item, why: string): Promise<void> {
  const r = record().reviews?.[k];
  delete record().reviews?.[k];
  ledger.move(task, it, 'refused', why);
  save();
  const who = cases.who(task);
  event(VACATION_EVENTS.skipped, `Left alone: ${who}`, {
    task: keyOf(task),
    to: who,
    detail: JSON.stringify({ why }),
  });
  if (r) await keep(task, r, '', `not sent: ${why}`);
}

// A message that asks nothing (a greeting, thanks, an FYI): the cheap first look settled it, so there is no draft turn and no
// advisor. The reply is a template (the person is away, their note); the case keeps what was done and the tiers used.
export async function acknowledge(task: Task, tiers: readonly string[]): Promise<void> {
  const who = cases.who(task);
  const text = awayText(chat.name(ownerIn('slack')), untilWord(), current().note);
  machine.endTurn(task, 'answered'); // no turn is running: the first look was the whole work
  const it = ledger.add(task, 'message', 'received', { to: 'requester', text });
  const stop = await stopReason(task);
  if (stop) {
    ledger.move(task, it, 'refused', stop);
    save();
    event(VACATION_EVENTS.skipped, `Left alone: ${who}`, {
      task: keyOf(task),
      to: who,
      detail: JSON.stringify({ who, why: stop }),
    });
    return;
  }
  const how = 'a plain acknowledgement: no draft turn and no advisor';
  ledger.move(task, it, 'approved', `${AUTO_NOTE}: ${how}`, { text });
  save();
  await errands.sendToRequester(task, it);
  await caseNote(
    task,
    `**Plain acknowledgement** · ${how}\n**Tiers:** ${[...tiers, 'draft: none', 'advisor: none'].join(' · ')}\n` +
      `**Sent:**\n${quote(text)}`,
  );
  if (it.state !== 'sent') return;
  await tellOwner(
    task,
    `:herb: **Replied for you** to **${who}** ${whereOf(task)}\n**They said:**\n${quote(firstSentence(asked(task), 300))}\n` +
      `**${config.NAME} said:**\n${quote(text)}\n_${how}._`,
    `Replied for you to ${who}`,
  );
}
