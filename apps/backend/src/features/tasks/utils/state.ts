// The companion's persisted state: tasks keyed by their chat thread (keyOf), polls, drafts... Each task is a row of
// companion.db's tasks table (its record, and its card for the hub), its ledger items and review rows of their own;
// the rest one JSON document per key in the store. The transports of old kept their own rows there (Telegram tg:*),
// which this leaves alone.
import type { Phase } from '@agentlab/core/companion-model';
import type { JobLink } from '@agentlab/core/jobs';
import { clip } from '@agentlab/core/text-rules';
import { itemFromRow, ledgerRow, type LineRow } from '@agentlab/platform/companion';
import { fingerprint, isRecord } from '@agentlab/platform/utils/json';
import { stamp } from '@agentlab/platform/utils/time';
import { useService } from '@/core/companion-runtime.ts';
import { reviewFromRow, reviewRow, type Review, type ReviewInsert } from '@/features/reviews/index.ts';
import type { ItemWrite, TasksBatch } from '@/features/tasks/repository.ts';
import { TasksService } from '@/features/tasks/service.ts';
import type { CardRow } from '@/features/tasks/schema.ts';
import { itemInsert } from './columns.ts';
import { COMP } from './host.ts';
import { State, Task, type Line, type Route } from './shapes.ts';

// a review's start retries the Python companion counted itself (the review job's attempts now)
const RETIRED_ENTRY_FIELDS = new Set(['tries', 'retry_at']);
const TRANSPORT_ROWS = ['tg:', 'wa:'];
// rows the first start's migration reads and removes (migrate.ts), not state
const MIGRATED_ROWS = new Set(['review_queue']);
// What was last written is kept as fingerprints of its JSON, not the text: every task's parts would otherwise live in
// memory twice, and the tasks only grow.
const written = new Map<string, bigint>(); // store key -> fingerprint last written
// each followed task's parts as last written: record:<key>, card:<key>, review:<key>, and its items' row ids
const writtenTasks = new Map<string, bigint>();
const writtenItems = new Map<string, Map<string, bigint>>(); // task key -> {item row id: fingerprint last written}

// A task saved before a field was always set reads with newTask's defaults for it.
function filled(raw: unknown): unknown {
  if (!isRecord(raw)) return raw;
  const t: Record<string, unknown> = { ...raw };
  if (t['model'] === 'fast') t['model'] = 'standard'; // a chat started on the retired fast model hands on alike
  const start = typeof t['start'] === 'string' ? t['start'] : stamp(0);
  const defaults: Record<string, unknown> = {
    title: '',
    outbox: '',
    line: null,
    start,
    burst_start: start,
    seen: start,
    step_from: start,
    asked: [],
    prs: [],
    workers_said: 0,
    last_status: '',
    last_status_at: 0,
    quiet_since: 0,
    options: {},
  };
  for (const [k, v] of Object.entries(defaults)) if (!(k in t)) t[k] = v;
  if (!('trigger_ts' in t) && typeof t['thread_ts'] === 'string') t['trigger_ts'] = t['thread_ts'];
  return t;
}

function withoutRetiredEntryFields(batch: unknown): unknown {
  if (!isRecord(batch) || !Array.isArray(batch['prs'])) return batch;
  const prs = batch['prs'].map((e: unknown) =>
    isRecord(e) ? Object.fromEntries(Object.entries(e).filter(([f]) => !RETIRED_ENTRY_FIELDS.has(f))) : e,
  );
  return { ...batch, prs };
}

// Vacation mode's `editing` (a reply the owner was writing, sent verbatim) and `needs` (the lines for Needs you, now read from
// each conversation's own state) are gone: a saved one is dropped.
const RETIRED_VACATION_FIELDS = new Set(['editing', 'needs']);
function withoutRetiredVacationFields(vacation: unknown): unknown {
  if (!isRecord(vacation)) return vacation;
  return Object.fromEntries(Object.entries(vacation).filter(([f]) => !RETIRED_VACATION_FIELDS.has(f)));
}

// The store's rows: everything but the tasks.
function rows(s: State): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(s)) if (k !== 'tasks' && v !== undefined) out[k] = v;
  return out;
}

// A task as its rows: the record (all but its ledger and review), its ledger items, its review.
function parts(k: string, t: Record<string, unknown>): [Record<string, unknown>, ItemWrite[], ReviewInsert | null] {
  const { items, review, ...record } = t;
  const ledger = (Array.isArray(items) ? items : [])
    .map((i: unknown) => (isRecord(i) ? ledgerRow(k, i) : undefined))
    .filter((i) => i !== undefined)
    .map((i) => {
      const [row, msgs] = itemInsert(i);
      return { row, msgs };
    });
  return [record, ledger, isRecord(review) ? reviewRow(k, review) : null];
}

// What the hub shows of a task beyond its record (publish.card), and the phase it shows (the record's, else the one its
// state works out): made once publish.ts is loaded and written with the task when it changes.
export type Shown = CardRow & { phase: Phase };
let cardOf: ((k: string, t: Task) => Shown) | undefined;
export function showWith(card: (k: string, t: Task) => Shown): void {
  cardOf = card;
}

// The changes of task `k` since it was last written, added to `batch`; when anything of it changed and there is a
// `card` to make, its card's too.
function changes(k: string, t: Record<string, unknown>, card: (() => Shown) | null, batch: TasksBatch): void {
  const [record, ledger, review] = parts(k, t);
  const recordPrint = fingerprint(record);
  const before = writtenItems.get(k) ?? new Map<string, bigint>();
  const now = new Map(ledger.map((i) => [i.row.id, fingerprint(i)]));
  const items = ledger.filter((i) => before.get(i.row.id) !== now.get(i.row.id));
  const goneItems = [...before.keys()].filter((id) => !now.has(id));
  const reviewPrint = review ? fingerprint(review) : undefined;
  const reviewChanged = writtenTasks.get(`review:${k}`) !== reviewPrint;
  const recordChanged = writtenTasks.get(`record:${k}`) !== recordPrint;
  if (!recordChanged && !items.length && !goneItems.length && !reviewChanged) return;
  const { phase, ...shown } = card ? card() : { phase: undefined };
  const row = 'id' in shown ? shown : null;
  const cardPrint = row ? fingerprint(row) : undefined;
  if (recordChanged || (cardPrint !== undefined && writtenTasks.get(`card:${k}`) !== cardPrint)) {
    batch.tasks.push({
      id: k,
      record,
      createdMs: Date.parse(String(record['start'])) || 0,
      card: row,
      ...(phase ? { phase } : {}),
    });
    writtenTasks.set(`record:${k}`, recordPrint);
    if (cardPrint !== undefined) writtenTasks.set(`card:${k}`, cardPrint);
  }
  batch.items.push(...items);
  batch.goneItems.push(...goneItems);
  writtenItems.set(k, now);
  if (!reviewChanged) return;
  if (review) batch.reviews.push(review);
  else batch.goneReviews.push(k);
  if (reviewPrint === undefined) writtenTasks.delete(`review:${k}`);
  else writtenTasks.set(`review:${k}`, reviewPrint);
}

function forget(k: string): void {
  for (const part of ['record', 'card', 'review']) writtenTasks.delete(`${part}:${k}`);
  writtenItems.delete(k);
}

const noChanges = (): TasksBatch => ({ tasks: [], gone: [], items: [], goneItems: [], reviews: [], goneReviews: [] });

// The tasks' cards as the hub shows them, those that changed written (the publish beat: what a card shows changes
// with more than its task, a poll or a person's name).
export function writeCards(cards: readonly CardRow[]): void {
  const changed = cards.filter(
    (c) => writtenTasks.has(`record:${c.id}`) && writtenTasks.get(`card:${c.id}`) !== fingerprint(c),
  );
  if (!changed.length) return;
  useService(TasksService, (r) => r.cards(changed));
  for (const c of changed) writtenTasks.set(`card:${c.id}`, fingerprint(c));
}

const writtenLines = new Map<string, bigint>(); // thread line row id -> fingerprint last written

// The thread lines of the cases, those that changed written. `whole`: these are that task's whole conversation, so its
// other stored lines are gone and removed.
export function writeLines(rows: readonly LineRow[], whole?: string): void {
  const changed = rows.filter((r) => writtenLines.get(r.id) !== fingerprint(r));
  const keep = whole === undefined ? undefined : { task: whole, keep: rows.map((r) => r.id) };
  if (!changed.length && !keep) return;
  const stale = useService(TasksService, (r) => r.lines(changed, keep));
  for (const r of changed) writtenLines.set(r.id, fingerprint(r));
  for (const id of stale) writtenLines.delete(id);
}

// The stored records, checked against State: one that doesn't fit stops the companion here.
export function load(): State {
  const mine = Object.entries(COMP.storeAll()).filter(
    ([k]) => !TRANSPORT_ROWS.some((p) => k.startsWith(p)) && !MIGRATED_ROWS.has(k),
  );
  const raw: Record<string, unknown> = { refused: [], drafts: {}, polls: {} };
  for (const [k, v] of mine) {
    raw[k] =
      k === 'review_batch' ? withoutRetiredEntryFields(v) : k === 'vacation' ? withoutRetiredVacationFields(v) : v;
  }
  const stored: Record<string, Record<string, unknown>> = {};
  for (const s of useService(TasksService, (r) => r.followed)) {
    const t: Record<string, unknown> = { ...s.record };
    if (s.items.length) t['items'] = s.items.map(itemFromRow);
    if (s.review) t['review'] = reviewFromRow(s.review);
    stored[s.id] = t;
  }
  raw['tasks'] = Object.fromEntries(Object.entries(stored).map(([k, t]) => [k, filled(t)]));
  const s = State.parse(raw);
  written.clear();
  writtenTasks.clear();
  writtenItems.clear();
  writtenLines.clear();
  for (const [k, v] of mine) written.set(k, fingerprint(v));
  for (const [k, t] of Object.entries(stored)) changes(k, t, null, noChanges());
  return s;
}

let loaded: State | undefined;
const live = (): State => (loaded ??= load());

// The state, read from the store when first used: loading the feature (the hub reads its tables) opens nothing.
export const state: State = new Proxy({} as State, {
  get: (_, key) => Reflect.get(live(), key) as unknown,
  set: (_, key, value) => Reflect.set(live(), key, value),
  has: (_, key) => Reflect.has(live(), key),
  deleteProperty: (_, key) => Reflect.deleteProperty(live(), key),
  ownKeys: () => Reflect.ownKeys(live()),
  getOwnPropertyDescriptor: (_, key) => Reflect.getOwnPropertyDescriptor(live(), key),
});

// A job about task `k`, said in its titles: the task's title in quotes, or "a chat" before it has one.
export function taskName(k: string): string {
  const title = state.tasks[k]?.title.trim();
  return title ? `“${clip(title, 60)}”` : 'a chat';
}

// The task's T3 chat, as a job's link (the hub makes it a link into the agent's T3).
export function taskChat(k: string | undefined): JobLink | undefined {
  const thread = k ? state.tasks[k]?.thread : undefined;
  return thread ? { label: 'T3 chat', thread } : undefined;
}

// Read the store again (a test's restart; the migration after it rewrote rows).
export function reload(): State {
  loaded = load();
  return loaded;
}

export function save(): void {
  const batch = noChanges();
  const show = cardOf;
  for (const [k, t] of Object.entries(state.tasks)) changes(k, t, show ? () => show(k, t) : null, batch);
  const keys = new Set(
    [...writtenTasks.keys()].filter((p) => p.startsWith('record:')).map((p) => p.slice('record:'.length)),
  );
  batch.gone = [...keys].filter((k) => !(k in state.tasks));
  for (const k of batch.gone) forget(k);
  const some = Object.values(batch).some((list: readonly unknown[]) => list.length > 0);
  if (some) useService(TasksService, (r) => r.save(batch));
  const all = rows(state);
  const changed: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(all)) {
    const print = fingerprint(v);
    if (written.get(k) !== print) {
      changed[k] = v;
      written.set(k, print);
    }
  }
  const gone = [...written.keys()].filter((k) => !(k in all));
  COMP.storePut(changed);
  if (gone.length) COMP.storeDelete(gone);
  for (const k of gone) written.delete(k);
}

export function key(channel: string, threadTs: string): string {
  return `${channel}:${threadTs}`;
}

// The task's key in state.tasks: its thread's, unless it shares the thread (reviews of one batch).
export function keyOf(task: Task): string {
  return task.key || key(task.channel, task.thread_ts);
}

export function reviewOf(task: Task): Review {
  return task.review ?? {};
}

export function newTask(
  channel: string,
  threadTs: string,
  thread: string,
  title: string,
  outbox: string,
  triggerTs: string,
  line: Line | null,
  route: Route,
  extra: Partial<Task> = {},
): Task {
  const now = stamp();
  const t: Task = {
    thread,
    title,
    route,
    channel,
    thread_ts: threadTs,
    outbox,
    trigger_ts: triggerTs,
    line,
    start: now,
    burst_start: now,
    seen: now,
    step_from: now,
    asked: [],
    prs: [],
    workers_said: 0,
    last_status: '',
    last_status_at: 0,
    quiet_since: 0,
    options: {},
    ...extra,
  };
  state.tasks[keyOf(t)] = Task.parse(t);
  const kept = state.tasks[keyOf(t)];
  save();
  if (!kept) throw new Error('the task was not kept');
  return kept;
}

// The task in a thread: the one keyed by it, or one that moved there (a guest mention continued in private keeps the key
// of its guest conversation).
export function taskIn(channel: string, threadTs: string): Task | undefined {
  return (
    state.tasks[key(channel, threadTs)] ??
    Object.values(state.tasks).find((t) => t.moved && t.channel === channel && t.thread_ts === threadTs)
  );
}
