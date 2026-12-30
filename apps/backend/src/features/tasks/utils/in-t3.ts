// The owner writing to a task's chat in T3 itself: the turn that becomes theirs, and the words of theirs it quotes.
import { chat } from '@/features/channels/index.ts';
import { bridgeClient as t3 } from '@/features/chats/index.ts';
import { errands, log } from './host.ts';
import * as machine from './lifecycle.ts';
import { readByOwnerAlone, setLine, THINKING } from './lines.ts';
import { closeLine, sentToColleague } from './progress.ts';
import type { Task } from './shapes.ts';

const GO_ON = /^\W*(continue|go on|keep going|resume|retry|try again)\W*$/i;

// The owner wrote to the chat in T3 itself while a turn the companion started ran: from that message on the turn is
// theirs, answered in T3 and never in the chat app (machine.inT3), and its thinking line closes (a waiting colleague's
// stays where it ticks). A bare "continue" only carries the companion's turn on.
export async function takenToT3(task: Task, s: t3.Snapshot): Promise<void> {
  const typed = s.typed;
  if (typed === null || !machine.running(task) || machine.inT3(task) || GO_ON.test(typed)) {
    return;
  }
  // a colleague still waiting on their case keeps their line: it says nothing of the owner, and closes with the turn
  const waited = task.line && chat.ticks(task.line.ch) && task.case && machine.party(task).kind === 'colleague';
  const keep = waited && !readByOwnerAlone(task) && !sentToColleague(task);
  machine.retakeTurn(task, 't3', 't3');
  if (keep) {
    await setLine(task, 'thinking…', THINKING, true);
    Object.assign(task, { last_status: '', last_status_at: 0 });
  } else await closeLine(task, 'continued in T3');
  log.info('the owner took the turn over in T3', task.thread);
  await errands.replaceHeldReply(task, 'you told the agent something new in T3');
}

// What the owner typed in T3 when the chat's latest ask is theirs; null when the companion sent it, or when a bare
// "continue" only carries the companion's turn on. Read from T3 now, not from the turn's record: a turn typed in T3 can
// write its messages, and even end, before a pass has seen it. The record's words stand only when a colleague's went into
// the chat after the owner's (aside.ts).
export async function typedInT3(task: Task): Promise<string | null> {
  if (!task.thread) return null;
  const latest = (await t3.snapshot(task.thread, '9999')).typed;
  const typed = latest ?? (machine.inT3(task) ? (machine.turn(task).typed ?? null) : null);
  if (typed === null || (machine.running(task) && !machine.inT3(task) && GO_ON.test(typed))) return null;
  return typed;
}
