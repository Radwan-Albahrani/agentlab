// A task's thinking line in its chat thread, and the tasks whose thread stays quiet.
import { VACATION_DIGEST_VIA, VACATION_TEAM_VIA } from '@agentlab/core/vacation-rules';
import { chat } from '@/features/channels/index.ts';
import { now } from '@/core/utils/clock.ts';
import * as machine from './lifecycle.ts';
import type { Line, Place, Task } from './shapes.ts';
import { reviewOf } from './state.ts';

export const THINKING = ':seedling: thinking…';

// A new thinking line: {ch, ts, since}, or null when the app refused it. It is always edited where it was posted,
// whoever's turn it is now.
export async function postLine(ch: string, tts: string, note: string): Promise<Line | null> {
  const ts = await chat.noteOnly(ch, tts, note);
  return ts ? { ch, ts, since: now() } : null;
}

export async function setLine(task: Task, text: string, note: string): Promise<void> {
  const line = task.line;
  if (!line) throw new Error('setLine needs a thinking line');
  await chat.update(line.ch, line.ts, text, { note });
}

// Who a message of this task is for, as the messages table says it: 'you' for the owner's own task, else the person.
export function toOf(task: Task): string {
  const p = machine.party(task);
  return p.kind === 'owner' ? 'you' : chat.name(p.user);
}

export function isReview(task: Task): boolean {
  return Object.keys(reviewOf(task)).length > 0;
}

// Does only the owner read what is posted at `place` (where the turn answers, by default)? Their private thread in a
// case, an errand's thread (the owner's own; the requester only gets what the agent sends), or their own DM with the
// companion; never a colleague's thread, whoever's turn it is.
export function readByOwnerAlone(task: Task, place: Place = machine.place(task)): boolean {
  if (place === 'source') return false;
  if (place === 'owner_dm') return true;
  if (place === 'case' || task.case?.head === 'errand') return true;
  return place === 'thread' && !task.case && machine.party(task).kind === 'owner' && chat.isDm(task.channel);
}

// No progress or final message in the chat app: a PR review (its progress shows on the batch card, features/reviews, so its
// thread gets only questions), a turn the owner started in T3 (machine.inT3: not even questions), or vacation mode's look at
// the team (what it sends goes to the teammates, and the owner reads it in the digest) or the one that writes the digest.
export function quiet(task: Task): boolean {
  const via = task.audit?.via;
  return isReview(task) || machine.inT3(task) || via === VACATION_TEAM_VIA || via === VACATION_DIGEST_VIA;
}
