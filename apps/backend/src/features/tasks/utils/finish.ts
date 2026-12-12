// How a turn ends: its outcome from the agent's last words, who is told, what the owner stopped, and the message that
// waited behind it that goes next.
import { firstSentence, mins, noEmoji } from '@agentlab/platform/chat/text';
import { MINUTE_MS, SECOND_MS, epochMs, stamp } from '@agentlab/platform/utils/time';
import { chat } from '@/features/channels/index.ts';
import { bridgeClient as t3 } from '@/features/chats/index.ts';
import { followUp } from './follow-up.ts';
import { COMP, cases, config, isOwner } from './host.ts';
import { later } from './later.ts';
import * as ledger from './ledger.ts';
import * as machine from './lifecycle.ts';
import { quiet } from './lines.ts';
import { withoutTrailingMarker } from './marker.ts';
import { askByMessage, closeLine, reply } from './progress.ts';
import { resetRetry } from './retry.ts';
import type { Outcome, Task } from './shapes.ts';
import { keyOf, reviewOf, save } from './state.ts';

const NO_ACTION = /^\s*`?NO_ACTION:?\s*([\s\S]*?)`?\s*$/; // an errand that needs nothing from the companion
const NO_REPLY = /^\s*`?NO_REPLY:?\s*([\s\S]*?)`?\s*$/; // nothing new to say this turn

export type TurnEndListener = (task: Task, outcome: Outcome, completed: boolean) => unknown;
const turnEndListeners: TurnEndListener[] = []; // as a turn ends: errands' (errands.ts)

export function onTurnEnd(fn: TurnEndListener): TurnEndListener {
  turnEndListeners.push(fn);
  return fn;
}

export type TurnEndHold = (task: Task) => Promise<boolean>;
const turnEndHolds: TurnEndHold[] = []; // true holds an ended turn's finish to a later pass: outbox.ts's deliveries

export function holdTurnEnd(fn: TurnEndHold): TurnEndHold {
  turnEndHolds.push(fn);
  return fn;
}

// A turn ended with `outcome`: every listener hears it (unguarded: a failure stops here).
export async function ended(task: Task, outcome: Outcome, completed: boolean): Promise<void> {
  for (const fn of turnEndListeners) await fn(task, outcome, completed);
}

// Does one of the holds keep the ended turn's finish to a later pass?
export async function held(task: Task): Promise<boolean> {
  for (const hold of turnEndHolds) if (await hold(task)) return true;
  return false;
}

// The turn is over: its final message goes out (reply), the turn ends with an explicit outcome, and whatever waited
// for it goes next. Exported for tests.
export async function finishTurn(task: Task, s: t3.Snapshot): Promise<void> {
  resetRetry(task);
  delete task.escalated;
  let final = task.latest || '';
  const took = s.last_done ? epochMs(s.last_done) - epochMs(task.burst_start) : 0;
  const tookLine = took >= MINUTE_MS ? mins(took) : '';
  const foot = [config.AGENT, task.route.project.split('/').at(-1) ?? '', tookLine].filter(Boolean).join(' · ');
  const status = s.last_status;
  const errand = machine.party(task).kind === 'errand';
  const noAction = errand ? NO_ACTION.exec(final) : null;
  const noReply = NO_REPLY.exec(final);
  final = withoutTrailingMarker(final, errand ? ['NO_REPLY', 'NO_ACTION'] : ['NO_REPLY']); // an answer then a marker
  let outcome: Outcome;
  let byPerson = false; // T3 shows a person stopped the turn
  if (status === 'failed') {
    outcome = 'failed';
    if (!quiet(task)) await reply(task, `:x: **That failed.**\n\n${final}`, foot, 'failed'); // a review's: features/reviews
  } else if (status === 'cancelled' || status === 'interrupted') {
    // restarting() has held a restart's cut: what reaches here was stopped (by its owner in T3)
    outcome = 'stopped';
    byPerson = true;
    if (!quiet(task)) await reply(task, ':black_square_for_stop: Stopped.', foot, 'stopped');
  } else if (noAction) {
    outcome = 'nothing_to_do';
    final = (noAction[1] ?? '').trim().slice(0, 200) || 'Nothing for me to do.';
    await closeLine(task, `nothing for me to do: ${final}`);
    ledger.add(task, 'final', 'silent', { to: machine.finalGoesTo(task), text: final });
  } else if (noReply) {
    outcome = 'silent';
    final = (noReply[1] ?? '').trim() || 'Nothing new to say.';
    await closeLine(task, 'done');
    ledger.add(task, 'final', 'silent', { to: machine.finalGoesTo(task), text: final });
  } else if (s.asked.length) {
    outcome = 'asked';
    if (!machine.inT3(task)) await askByMessage(task, final, s.asked, foot);
  } else {
    outcome = 'answered';
    if (!quiet(task)) await reply(task, final || '_(no reply)_', foot);
  }
  await ended(task, outcome, status === 'completed');
  if (outcome === 'failed') await chat.react(task.channel, task.trigger_ts, 'eyes', true);
  else await chat.reactDone(task.channel, task.trigger_ts);
  await chat.turnEnded(task.channel, task.trigger_ts, final, outcome);
  COMP.event(
    outcome === 'failed' ? 'failed' : 'finished',
    `${(task.title || '').slice(0, 80)}: ${outcome.replaceAll('_', ' ')}`,
    {
      task: keyOf(task),
      detail: firstSentence(noEmoji(final), 300),
      ok: outcome !== 'failed',
    },
  );
  Object.assign(task, { quiet_since: 0, last_status: '', last_status_at: 0, ended: stamp() });
  machine.endTurn(task, outcome, byPerson);
  nextInLine(task);
}

// The owner's Stop from the hub: the chat and its running helpers are stopped, and only once T3 shows them settled does
// the turn end as stopped (nothing nudges or retries it then); -> '' or why it is still running.
export async function stopByOwner(task: Task): Promise<string> {
  if (!machine.running(task)) return '';
  const s = await t3.snapshot(task.thread, task.seen);
  const helpers = s.workers.filter(([, , busy]) => busy).map(([id]) => id);
  machine.stopSent(task);
  save();
  const res = await t3.stop(task.thread);
  if (!res.ok) {
    machine.stopCleared(task); // nothing was interrupted
    save();
    return `T3 refused the stop (${t3.replyText(res).slice(0, 200)})`;
  }
  for (const id of helpers) await t3.stop(id);
  if (!(await t3.settles(task.thread))) return `T3 still shows it running after ${t3.SETTLE_WAIT_MS / SECOND_MS} s`;
  if (!machine.running(task)) return ''; // its own pass ended it meanwhile
  machine.cancelPause(task, 'you stopped it');
  await finishTurn(task, { ...(await t3.snapshot(task.thread, task.seen)), last_status: 'cancelled' });
  const r = reviewOf(task);
  COMP.event('stopped', r.id ? `You stopped the review of ${r.id}` : `You stopped: ${task.title || ''}`, {
    task: keyOf(task),
  });
  return '';
}

// The oldest message that waited for the turn goes now: the owner's private word (cases.ask) or a follow-up.
export function nextInLine(task: Task): boolean {
  const waiting = cases.nextInLine(task);
  if (!waiting) return false;
  if (isOwner(waiting.by)) {
    later('queued ask', () => cases.ask(task, waiting.text, waiting.files, waiting.ts));
  } else {
    later('queued follow-up', () => followUp(task, waiting.text, waiting.files, waiting.ts, 'thread', waiting.by));
  }
  save();
  return true;
}
