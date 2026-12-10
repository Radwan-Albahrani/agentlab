// A task's explicit states: who it is with (party), where the owner follows it (case), the turn under way (turn), and
// what the hub shows (phase). Every change goes through the functions here; nothing is inferred from leftovers.
//
// party  owner (the owner's own task) | colleague (someone the owner lets use it) | errand (someone who asked the owner)
// case   {head, mode, copy, private}: where the owner follows a party's conversation (never for party owner)
//          head  own (a message it posted in the owner's DM) | card (the requests channel's card) | errand
//          mode  private (the colleague hears only what the agent sends them) | shared (answered in their thread)
// turn   {n, by, place, state, outcome, at, ended}
//          by     owner | colleague | decision | t3 (started in T3 directly) | system
//          place  where the message the agent answers was written: thread | case | t3 (answered in T3 only)
//          state  running -> ended; outcome answered | asked | silent | nothing_to_do | failed | stopped
// question  the agent waits on an answer to its question
// paused    {at, resumes_at, run, why} while a running turn waits out a usage limit or an expired sign-in
// phase     derived from the above plus the ledger, stored for the hub
import type { Phase } from '@agentlab/core/companion-model';
import { PHASES } from '@agentlab/core/companion-model';
import { chat } from '@/features/channels/index.ts';
import { IllegalStateError } from '@/features/tasks/machine.ts';
import { isOwner, log, owner as firstOwner } from './host.ts';
import { later } from './later.ts';
import * as ledger from './ledger.ts';
import {
  HEADS,
  MODES,
  OUTCOMES,
  PARTY_KINDS,
  PLACES,
  TURN_BY,
  type DmThread,
  type Head,
  type Mode,
  type Outcome,
  type Party,
  type PartyKind,
  type Pause,
  type Place,
  type Task,
  type Turn,
  type TurnBy,
} from './shapes.ts';
import { save } from './state.ts';

export { IllegalStateError };

// owner: the owner as the conversation's app knows them (the home app's for work from the hub).
export function partyOf(guest?: string | null, requester?: string | null, owner: string = firstOwner()): Party {
  if (requester) return { kind: 'errand', user: requester };
  if (guest && !isOwner(guest)) return { kind: 'colleague', user: guest };
  return { kind: 'owner', user: owner };
}

export function party(task: Task): Party {
  return task.party ?? { kind: 'owner', user: chat.owner(task.channel) };
}

export function isColleague(task: Task): boolean {
  return party(task).kind === 'colleague';
}

export function setParty(task: Task, kind: PartyKind, user: string): void {
  if (!PARTY_KINDS.includes(kind)) throw new IllegalStateError(`party '${kind}'`);
  const old = party(task).kind;
  if (old !== 'owner' && old !== kind) throw new IllegalStateError(`party ${old} -> ${kind}`);
  task.party = { kind, user };
}

// The owner's case: `priv`, the thread where they and the companion talk, and `copy`, the thread with the copy of the
// conversation (every head but an errand's, whose thread is the owner's own).
export function openCase(
  task: Task,
  head: Head,
  priv: DmThread,
  copy: DmThread | null = null,
  mode: Mode = 'private',
): void {
  if (!HEADS.includes(head) || !MODES.includes(mode)) throw new IllegalStateError(`case ${head}/${mode}`);
  if (party(task).kind === 'owner') throw new IllegalStateError('the owner needs no case for their own task');
  if (task.case) throw new IllegalStateError('the task has a case already');
  if ((head === 'errand') !== (copy === null)) {
    throw new IllegalStateError(`a ${head} case ${copy ? 'has' : 'needs'} a copy thread`);
  }
  task.case = { head, mode, copy, private: priv };
}

// The case's copy and its private talk are two threads (a case opened before they were kept apart has one).
export function split(task: Task): boolean {
  const c = task.case;
  return Boolean(c?.copy && (c.copy.ch !== c.private.ch || c.copy.ts !== c.private.ts));
}

export function caseMode(task: Task): string {
  return task.case?.mode ?? '';
}

export function turn(task: Task): Turn {
  return task.turn ?? {};
}

// Where the current (or last) turn is answered.
export function place(task: Task): Place {
  return turn(task).place ?? 'thread';
}

// Where the agent's final message goes: 'case' (the owner, privately), 'thread' or 't3' (nowhere in the chat app).
export function finalGoesTo(task: Task): Place {
  if (inT3(task)) return 't3';
  const c = task.case;
  if (!c || c.head === 'errand') return 'thread';
  const by = turn(task).by;
  if (c.mode === 'private' && (by === 'colleague' || by === 'decision' || by === 'system')) return 'case';
  return place(task);
}

// A turn's who and where fit: a message written in T3 is answered in T3, and only such a message is.
function check(task: Task, by: TurnBy, at: Place): void {
  if (!TURN_BY.includes(by) || !PLACES.includes(at)) throw new IllegalStateError(`turn by '${by}' at '${at}'`);
  if ((by === 't3') !== (at === 't3')) {
    throw new IllegalStateError(`turn by '${by}' at '${at}': a turn started in T3 is answered there, and only it`);
  }
  if (at === 'case' && !task.case) throw new IllegalStateError('no case to answer in');
}

// A new turn: whoever's message (or decision) the agent is now answering, and where it was written.
export function beginTurn(task: Task, by: TurnBy, at: Place): void {
  check(task, by, at);
  const t = turn(task);
  if (t.state === 'running') throw new IllegalStateError(`turn ${t.n ?? 0} is still running`);
  task.turn = { n: (t.n ?? 0) + 1, by, place: at, state: 'running', outcome: '', at: Date.now() / 1000, ended: 0 };
  delete task.pause_closed;
  delete task.stop_cause;
  settle(task);
}

// The running turn is taken over by a new message (`by`, written at `at`): it is answered there now.
export function retakeTurn(task: Task, by: TurnBy, at: Place): void {
  check(task, by, at);
  if (turn(task).state !== 'running' || !task.turn) {
    beginTurn(task, by, at);
    return;
  }
  task.turn.by = by;
  task.turn.place = at;
}

export function endTurn(task: Task, outcome: Outcome): void {
  if (!OUTCOMES.includes(outcome)) throw new IllegalStateError(`outcome '${outcome}'`);
  const t = task.turn;
  if (t?.state !== 'running') throw new IllegalStateError('no turn is running');
  t.state = 'ended';
  t.outcome = outcome;
  t.ended = Date.now() / 1000;
  settle(task);
}

export function running(task: Task): boolean {
  return turn(task).state === 'running';
}

// How the last turn ended ('' while one runs).
export function outcome(task: Task): Outcome | '' {
  return turn(task).outcome ?? '';
}

export function ownersTurn(task: Task): boolean {
  const by = turn(task).by;
  return running(task) && (by === 'owner' || by === 't3') && Boolean(task.case);
}

// The turn under way (or the last) was started by the owner typing in T3: it is answered there, and the chat app
// shows nothing of it.
export function inT3(task: Task): boolean {
  const t = turn(task);
  return t.by === 't3' || t.place === 't3';
}

export function asking(task: Task): boolean {
  return Boolean(task.question);
}

// The only way the question flag changes: the phase follows at once.
export function setAsking(task: Task, asked: boolean): void {
  if (asking(task) !== asked) {
    task.question = asked;
    settle(task);
  }
}

export function paused(task: Task): Pause | null {
  return task.paused ?? null;
}

// The turn waits for T3 to resume the chat at the usage limit's reset (resumesAt: epoch, or null if unknown), or for
// the agent's model sign-in to work again (why 'signin').
export function pause(
  task: Task,
  at: number,
  resumesAt: number | null,
  run: string | null,
  why: Pause['why'] = 'limit',
): void {
  if (!running(task)) throw new IllegalStateError('only a running turn can pause');
  task.paused = { at, resumes_at: resumesAt, run, why };
  settle(task);
}

// The pause ends (T3 resumed, or the wait is given up); false if there was none.
export function unpause(task: Task): boolean {
  if (!task.paused) return false;
  delete task.paused;
  settle(task);
  return true;
}

export function phaseOf(task: Task): Phase {
  if (ledger.pending(task).length) return 'waiting_owner';
  if (running(task)) {
    if (paused(task)) return 'paused';
    return asking(task) ? 'waiting_answer' : 'working';
  }
  const out = outcome(task) || 'answered';
  if (out === 'asked') return 'waiting_answer';
  if (out === 'silent') return 'answered';
  return out;
}

export type PhaseListener = (task: Task) => Promise<void> | void;
const phaseListeners: PhaseListener[] = []; // the case head (cases.ts)

export function onPhase(fn: PhaseListener): void {
  phaseListeners.push(fn);
}

// Recompute the stored phase; true when it changed.
export function settle(task: Task): boolean {
  const p = phaseOf(task);
  if (!PHASES.includes(p)) throw new IllegalStateError(`phase '${p}'`);
  if (task.phase === p) return false;
  task.phase = p;
  task.phases ??= [];
  task.phases.push([p, Date.now() / 1000]);
  task.phases.splice(0, Math.max(0, task.phases.length - 30));
  shown(task);
  save();
  return true;
}

// What the task shows changed (its phase, or a new case summary): the listeners show it again.
export function shown(task: Task): void {
  for (const fn of phaseListeners) later('phase listener', () => fn(task));
}

ledger.onChange((task, it, old) => {
  if (it.state === 'awaiting_owner' || old === 'awaiting_owner') settle(task);
});

// After a restart: a turn that is not running has no live thinking line, and each phase is recomputed.
export function prepareAll(tasks: Iterable<Task>): void {
  for (const t of tasks) {
    if (!running(t)) t.line = null;
    settle(t);
  }
  log.info('tasks prepared');
}
