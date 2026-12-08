// The companion's persisted state: tasks keyed by their chat thread (keyOf), polls, drafts... One JSON document per
// key in companion.db's store: task:<key> per task, the rest as themselves. The transports keep their own rows there
// (Telegram tg:*, WhatsApp wa:*), which this leaves alone.
import { COMP } from './config.ts';
import { State, Task, type Line, type Review, type Route } from './shapes.ts';
import type { JobLink } from '@agentlab/core/jobs';
import { stamp } from '@agentlab/platform/utils/time';

// task fields a newer companion no longer keeps: dropped on load, so the next save rewrites the task without them
export const RETIRED_TASK_FIELDS = ['nudged', 'told_t3'];
// a review's start retries the Python companion counted itself (the review job's attempts now)
const RETIRED_ENTRY_FIELDS = new Set(['tries', 'retry_at']);
const TRANSPORT_ROWS = ['tg:', 'wa:'];
// rows the first start's migration reads and removes (migrate.ts), not state
const MIGRATED_ROWS = new Set(['review_queue']);
const written = new Map<string, string>(); // store key -> JSON last written

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

// A task saved before a field was always set reads with newTask's defaults for it.
function filled(raw: unknown): unknown {
  if (!isRecord(raw)) return raw;
  const t: Record<string, unknown> = { ...raw };
  for (const f of RETIRED_TASK_FIELDS) delete t[f];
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

function rows(s: State): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, t] of Object.entries(s.tasks)) out[`task:${k}`] = t;
  for (const [k, v] of Object.entries(s)) if (k !== 'tasks' && v !== undefined) out[k] = v;
  return out;
}

// Python's json.dumps(sort_keys=True), so an unchanged record is recognised whatever its key order.
function sorted(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) =>
    isRecord(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, v[k]]),
        )
      : v,
  );
}

// The stored records, checked against State: one that doesn't fit stops the companion here.
export function load(): State {
  const mine = Object.entries(COMP.storeAll()).filter(
    ([k]) => !TRANSPORT_ROWS.some((p) => k.startsWith(p)) && !MIGRATED_ROWS.has(k),
  );
  const raw: Record<string, unknown> = { refused: [], drafts: {}, polls: {} };
  const tasks: Record<string, unknown> = {};
  for (const [k, v] of mine) {
    if (k.startsWith('task:')) tasks[k.slice(5)] = filled(v);
    else if (k === 'review_batch') raw[k] = withoutRetiredEntryFields(v);
    else raw[k] = v;
  }
  raw['tasks'] = tasks;
  const s = State.parse(raw);
  written.clear();
  for (const [k, v] of mine) written.set(k, sorted(v));
  return s;
}

export let state: State = load();

// A job about task `k`, said in its titles: the task's title in quotes, or "a chat" before it has one.
export function taskName(k: string): string {
  const title = state.tasks[k]?.title.trim();
  return title ? `“${title.length > 60 ? `${title.slice(0, 59)}…` : title}”` : 'a chat';
}

// The task's T3 chat, as a job's link (the hub makes it a link into the agent's T3).
export function taskChat(k: string | undefined): JobLink | undefined {
  const thread = k ? state.tasks[k]?.thread : undefined;
  return thread ? { label: 'T3 chat', thread } : undefined;
}

// Read the store again (a test's restart; the migration after it rewrote rows).
export function reload(): State {
  state = load();
  return state;
}

export function save(): void {
  const all = rows(state);
  const changed: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(all)) {
    const text = sorted(v);
    if (written.get(k) !== text) {
      changed[k] = v;
      written.set(k, text);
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
