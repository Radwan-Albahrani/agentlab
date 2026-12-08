// The ledger: every message in and out of a task, and everything waiting on the owner, as items with explicit states.
// One list per task (task.items): the only record of what was said, sent, refused or decided; the case threads in the
// owner's DM, the agent's receipts file and the hub's Cases tab are all views of it.
//   in           a message to the companion: from the colleague, or the owner's private word in a case
//   final        the agent's final message of a turn
//   message      something the agent sent or wants to send (send.json "message")
//   edit         a change to a message it sent before
//   approval     a sensitive step that needs the owner's OK
//   credential   a first-login password to DM to someone
//   poll_change  a change to an open poll
//   review       pull requests the agent hands to the review queue
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { ItemKind, ItemState } from '@agentlab/core/companion-model';
import type { ItemRow } from '@agentlab/platform/companion';
import { writeFileAtomic } from '@agentlab/platform/files';
import * as attachments from './attachments.ts';
import { FILES, log } from './config.ts';
import { IllegalStateError, Machine } from './fsm.ts';
import { later } from './later.ts';
import type { Item, ItemData, Json, Task } from './shapes.ts';
import { keyOf, save } from './state.ts';

export const STATES: Readonly<Record<ItemKind, readonly ItemState[]>> = {
  in: ['received'],
  final: ['sent', 'silent'],
  message: ['received', 'awaiting_owner', 'approved', 'sent', 'refused', 'rejected', 'replaced', 'failed', 'dry_run'],
  edit: ['received', 'awaiting_owner', 'approved', 'sent', 'refused', 'rejected', 'replaced', 'failed'],
  approval: ['received', 'awaiting_owner', 'approved', 'rejected', 'replaced', 'withdrawn', 'refused'],
  credential: ['received', 'awaiting_owner', 'sent', 'rejected', 'refused', 'failed', 'lost'],
  poll_change: ['received', 'applied', 'refused'],
  review: ['received', 'applied', 'refused'],
};
export const MOVES: Partial<Record<ItemState, readonly ItemState[]>> = {
  received: ['awaiting_owner', 'approved', 'sent', 'applied', 'refused', 'failed', 'dry_run'],
  awaiting_owner: ['approved', 'sent', 'rejected', 'replaced', 'withdrawn', 'failed', 'lost'],
  approved: ['sent', 'failed'],
};
export const OPEN: readonly ItemState[] = ['received', 'awaiting_owner', 'approved'];
export const NEVER_WENT: readonly ItemState[] = [
  'refused',
  'rejected',
  'replaced',
  'withdrawn',
  'failed',
  'dry_run',
  'lost',
];
export const LABELS: Readonly<Record<ItemState, string>> = {
  received: 'received',
  awaiting_owner: 'waiting for the owner',
  approved: 'approved',
  sent: 'sent',
  silent: 'nothing to say',
  applied: 'applied',
  refused: 'refused',
  rejected: 'rejected by the owner',
  replaced: 'replaced by a newer one',
  withdrawn: 'withdrawn',
  failed: 'failed',
  dry_run: 'not sent (dry run)',
  lost: 'lost (the companion restarted)',
};

// Each kind's machine: its STATES, moving only along MOVES between them.
export const ITEM = Object.fromEntries(
  (Object.entries(STATES) as [ItemKind, readonly ItemState[]][]).map(([kind, states]) => [
    kind,
    new Machine<ItemState>(
      `${kind} item`,
      Object.fromEntries(states.map((s) => [s, (MOVES[s] ?? []).filter((to) => states.includes(to))])) as Record<
        ItemState,
        ItemState[]
      >,
    ),
  ]),
) as Record<ItemKind, Machine<ItemState>>;

export type Listener = (task: Task, it: Item, old: ItemState | null) => Promise<void> | void;
const listeners: Listener[] = []; // the case's private thread renders from here (cases.ts)
let mute = false;

export function listen(fn: Listener): void {
  listeners.push(fn);
}

// Record without showing (a migration of what was already shown).
export function muted<T>(fn: () => T): T {
  mute = true;
  try {
    return fn();
  } finally {
    mute = false;
  }
}

export function items(task: Task): Item[] {
  task.items ??= [];
  return task.items;
}

// A new item in its kind's first state (or `state`, one of its kind's states).
export function add(task: Task, kind: ItemKind, state?: ItemState | null, fields: ItemData = {}): Item {
  const machine = ITEM[kind];
  let first: ItemState;
  try {
    first = machine.first(state ?? STATES[kind][0] ?? 'received');
  } catch (error) {
    throw new IllegalStateError(`${kind} cannot start as ${state ?? ''}: ${String(error)}`);
  }
  const now = Date.now() / 1000;
  const defined = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)) as ItemData;
  const it: Item = {
    id: String(items(task).length + 1),
    kind,
    state: first,
    at: now,
    updated: now,
    history: [[first, now, fields.note ?? '']],
    ...defined,
  };
  items(task).push(it);
  changed(task, it, null);
  return it;
}

// Move `it` to `state` along its kind's machine; anything else raises IllegalStateError.
export function move(task: Task, it: Item, state: ItemState, note = '', fields: ItemData = {}): Item {
  const old = it.state;
  try {
    ITEM[it.kind].to(old, state);
  } catch {
    throw new IllegalStateError(`${it.kind} ${it.id}: ${old} -> ${state}`);
  }
  if (state === 'sent' && attachments.ready(it).length) {
    throw new IllegalStateError(`${it.kind} ${it.id}: sent while its files are still waiting to go`);
  }
  if (NEVER_WENT.includes(state)) attachments.settle(it, 'withheld', LABELS[state]);
  const now = Date.now() / 1000;
  it.state = state;
  it.updated = now;
  Object.assign(it, Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)));
  if (note) it.note = note;
  it.history.push([state, now, note]);
  changed(task, it, old);
  return it;
}

export function get(task: Task, id: string | number): Item | undefined {
  return items(task).find((i) => i.id === String(id));
}

// The item whose decision card is the message `ts`.
export function onCard(task: Task, ts: string): Item | undefined {
  return items(task).find((i) => i.card?.ts === ts);
}

// Items waiting for the owner, oldest first.
export function pending(task: Task, kind?: ItemKind): Item[] {
  return items(task).filter((i) => i.state === 'awaiting_owner' && (kind === undefined || i.kind === kind));
}

export function latest(task: Task, kind: ItemKind, states: readonly ItemState[] = OPEN): Item | undefined {
  return items(task).findLast((i) => i.kind === kind && states.includes(i.state));
}

// What the turn under way produced.
export function turnItems(task: Task): Item[] {
  const since = task.turn?.at ?? 0;
  return items(task).filter((i) => i.at >= since);
}

function changed(task: Task, it: Item, old: ItemState | null): void {
  task.items_rev = (task.items_rev ?? 0) + 1;
  if (!mute) {
    for (const fn of listeners) later('ledger listener', () => fn(task, it, old));
  }
  receipts(task);
  save();
}

// An item's "to" as the agent may write it again (never a display label like "this thread").
function toWritten(i: Item): unknown {
  if (i.to === 'thread') return 'thread';
  return i.raw_to || i.label || i.to || '';
}

// outbox/<task>/receipts.json: what became of everything the agent handed over, for the agent to read.
export function receipts(task: Task): void {
  if (!task.outbox) return;
  const box = join(FILES, 'outbox', task.outbox);
  const rows = items(task)
    .filter((i) => i.kind !== 'in' && i.kind !== 'final')
    .map((i) => ({
      id: i.id,
      type: i.kind,
      to: toWritten(i),
      state: i.state,
      meaning: LABELS[i.state],
      note: i.note ?? '',
      text: (i.text ?? '').slice(0, 120),
      files: (i.attachments ?? []).map((a) => ({ name: a.name, state: a.state, why: a.note })),
    }));
  try {
    mkdirSync(box, { recursive: true });
    writeFileAtomic(join(box, 'receipts.json'), JSON.stringify(rows, null, 1));
  } catch (error) {
    log.warn('receipts not written:', error);
  }
}

// What the hub gets of an item; never cards, drafts' markup or file paths.
export const SHOWN = [
  'by',
  'to',
  'label',
  'text',
  'files',
  'private',
  'note',
  'ref',
  'action',
  'details',
  'side',
  'question',
  'where',
  'history',
] as const;

function shown(i: Item): Json {
  const data: Json = {};
  for (const f of SHOWN) {
    const v = i[f];
    if (v === undefined || v === '' || (Array.isArray(v) && !v.length)) continue;
    data[f] = v;
  }
  if (i.attachments?.length)
    data['attachments'] = i.attachments.map((a) => ({ name: a.name, state: a.state, note: a.note }));
  return data;
}

// The items as the hub stores them (companion.db `items`).
export function rows(task: Task): ItemRow[] {
  const k = keyOf(task);
  return items(task).map((i) => ({
    id: `${k}#${i.id}`,
    task: k,
    seq: Number(i.id),
    kind: i.kind,
    state: i.state,
    at: i.at,
    data: shown(i),
  }));
}
