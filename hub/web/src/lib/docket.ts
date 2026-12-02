import type { DocketCard, DocketColumnId, DocketStage, DocketWaits } from '../api/types';
import { span } from './format';

// Docket's pure logic: what a card's state reads as, filters, list grouping and sorting, and the optimistic move the
// board shows before the agent answers.

export const COLUMN_IDS: DocketColumnId[] = ['backlog', 'ready', 'working', 'review', 'done'];

export const PRIORITIES = [1, 2, 3, 4, 0] as const;
export type Priority = (typeof PRIORITIES)[number];
export const PRIORITY_LABEL: Record<Priority, string> = { 0: 'No priority', 1: 'Urgent', 2: 'High', 3: 'Medium', 4: 'Low' };

const STAGE_LABEL: Record<DocketStage, string> = {
  '': '',
  queued: 'Queued',
  planning: 'Planning',
  plan_ok: 'Plan ready',
  working: 'Working',
  pr_open: 'PR open',
  reviewing: 'In review',
  fixing: 'Fixing review notes',
  merge_ok: 'Ready to merge',
  merging: 'Merging',
  merged: 'Merged',
  blocked: 'Blocked',
  stopped: 'Stopped',
  failed: 'Failed',
};
export const stageLabel = (s: DocketStage) => STAGE_LABEL[s];

// the stages where a run is under way (the agent's, or waiting on a step of it)
const RUNNING = new Set<DocketStage>([
  'queued',
  'planning',
  'plan_ok',
  'working',
  'pr_open',
  'reviewing',
  'fixing',
  'merge_ok',
  'merging',
  'blocked',
]);
export const isRunning = (c: DocketCard) => RUNNING.has(c.stage);

/** What a stage's colour means: steel while it runs, amber where it waits on you, coral broken, green merged. */
export function stageTone(c: DocketCard): 'info' | 'warn' | 'bad' | 'ok' | 'idle' {
  if (c.waits_on === 'you') return 'warn';
  if (c.stage === 'failed' || c.waits_on === 'stuck') return 'bad';
  if (c.stage === 'merged') return 'ok';
  return isRunning(c) ? 'info' : 'idle';
}

export const WAITS_LABEL: Record<Exclude<DocketWaits, ''>, string> = {
  you: 'Needs you',
  someone: 'Waiting on someone',
  stuck: 'Stuck',
};

export const STEPS = ['Plan', 'Work', 'PR', 'Review', 'Merge'] as const;

/** Which step of Plan → Work → PR → Review → Merge the run is on (5: all done, -1: not started). A side stage keeps
 * the step its card had reached, read from what it has. */
export function stepOf(c: DocketCard): number {
  switch (c.stage) {
    case 'queued':
    case 'planning':
    case 'plan_ok':
      return 0;
    case 'working':
      return 1;
    case 'pr_open':
      return 2;
    case 'reviewing':
    case 'fixing':
      return 3;
    case 'merge_ok':
    case 'merging':
      return 4;
    case 'merged':
      return 5;
    case '':
      return -1;
    default:
      return c.pr ? 3 : c.plan.length ? 1 : 0;
  }
}

/** How long it has sat in its column, in its largest unit: "3 d", "5 h", "12 min". */
export const ageIn = (c: DocketCard, now: number) =>
  span(now - c.entered)
    .split(' ')
    .slice(0, 2)
    .join(' ');

export interface Filters {
  agent: '' | 'yes' | 'no';
  label: string;
  priority: Priority | null;
  waits: DocketWaits;
  q: string;
}

export const NO_FILTERS: Filters = { agent: '', label: '', priority: null, waits: '', q: '' };

/** How many filters are on (the search not counted: it shows in its own field). */
export const filtersOn = (f: Filters) => [f.agent, f.label, f.priority !== null, f.waits].filter(Boolean).length;

export function matches(c: DocketCard, f: Filters): boolean {
  if (f.agent && c.agent !== (f.agent === 'yes')) return false;
  if (f.label && !c.labels.includes(f.label)) return false;
  if (f.priority !== null && c.priority !== f.priority) return false;
  if (f.waits && c.waits_on !== f.waits) return false;
  const q = f.q.trim().toLowerCase();
  if (!q) return true;
  return [c.title, c.linear_key, c.project, ...c.labels].some((s) => s.toLowerCase().includes(q));
}

/** Every label on the board, A to Z. */
export const labelsOf = (cards: DocketCard[]) => [...new Set(cards.flatMap((c) => c.labels))].sort((a, b) => a.localeCompare(b));

export const byPosition = (a: DocketCard, b: DocketCard) => a.position - b.position;

/** A column's cards in their order. */
export const columnCards = (cards: DocketCard[], column: DocketColumnId) =>
  cards.filter((c) => c.column === column).sort(byPosition);

export type Status = 'you' | 'stuck' | 'running' | 'someone' | 'idle' | 'done';
export const STATUS_LABEL: Record<Status, string> = {
  you: 'Needs you',
  stuck: 'Stuck',
  running: 'Agent working',
  someone: 'Waiting on someone',
  idle: 'Not started',
  done: 'Done',
};
const STATUS_ORDER: Status[] = ['you', 'stuck', 'running', 'someone', 'idle', 'done'];

export function statusOf(c: DocketCard): Status {
  if (c.waits_on === 'you' || c.waits_on === 'stuck' || c.waits_on === 'someone') return c.waits_on;
  if (c.column === 'done') return 'done';
  return isRunning(c) ? 'running' : 'idle';
}

export type GroupBy = 'column' | 'status' | 'priority';
export type SortBy = 'manual' | 'priority' | 'updated' | 'age';

const rank = (p: number) => (p === 0 ? 5 : p);

const SORTS: Record<SortBy, (a: DocketCard, b: DocketCard) => number> = {
  manual: (a, b) => COLUMN_IDS.indexOf(a.column) - COLUMN_IDS.indexOf(b.column) || byPosition(a, b),
  priority: (a, b) => rank(a.priority) - rank(b.priority) || byPosition(a, b),
  updated: (a, b) => b.updated - a.updated,
  age: (a, b) => a.entered - b.entered,
};

export interface Group {
  key: string;
  label: string;
  cards: DocketCard[];
}

/** The list's groups in their order, each sorted; `names` labels the columns. Empty groups are kept for columns (each
 * says what it holds) and left out otherwise. */
export function groupCards(cards: DocketCard[], by: GroupBy, sort: SortBy, names: Record<DocketColumnId, string>): Group[] {
  const sorted = [...cards].sort(SORTS[sort]);
  if (by === 'column')
    return COLUMN_IDS.map((id) => ({ key: id, label: names[id], cards: sorted.filter((c) => c.column === id) }));
  if (by === 'status')
    return STATUS_ORDER.map((s) => ({ key: s, label: STATUS_LABEL[s], cards: sorted.filter((c) => statusOf(c) === s) })).filter(
      (g) => g.cards.length,
    );
  return PRIORITIES.map((p) => ({
    key: String(p),
    label: PRIORITY_LABEL[p],
    cards: sorted.filter((c) => c.priority === p),
  })).filter((g) => g.cards.length);
}

/** Where a card sits: its column and the card after it (null: last), so a move can be put back. */
export function placeOf(cards: DocketCard[], id: string): { column: DocketColumnId; before: string | null } | null {
  const card = cards.find((c) => c.id === id);
  if (!card) return null;
  const order = columnCards(cards, card.column).map((c) => c.id);
  return { column: card.column, before: order[order.indexOf(id) + 1] ?? null };
}

/** Which card a drag moved from `old` to `next` (the same cards): the one whose removal leaves both orders alike. */
export function movedIn(old: string[], next: string[]): string | null {
  const without = (order: string[], id: string) => order.filter((x) => x !== id).join('\n');
  return next.find((id, i) => old[i] !== id && without(old, id) === without(next, id)) ?? null;
}

/** The card after `id` in a new order (null: it is last): what a move sends as `before`. */
export const beforeIn = (order: string[], id: string) => order[order.indexOf(id) + 1] ?? null;

/** The board as it looks once `id` moved to `column` before `before` (null: the end), as the agent will place it:
 * halfway between its new neighbours. */
export function moveCard(
  cards: DocketCard[],
  id: string,
  column: DocketColumnId,
  before: string | null,
  now: number,
): DocketCard[] {
  const peers = columnCards(cards, column).filter((c) => c.id !== id);
  const at = before === null ? -1 : peers.findIndex((c) => c.id === before);
  let position: number;
  if (at < 0) position = (peers.at(-1)?.position ?? 0) + 1;
  else {
    const hi = peers[at]?.position ?? 0;
    const lo = at > 0 ? (peers[at - 1]?.position ?? hi - 2) : hi - 2;
    position = (lo + hi) / 2;
  }
  return cards.map((c) =>
    c.id === id ? { ...c, column, position, entered: c.column === column ? c.entered : now, updated: now } : c,
  );
}

/** The next card's id `step` places from `current` in `ids` (the first when none is focused), held at the ends. */
export function stepFocus(ids: string[], current: string | null, step: number): string | null {
  if (!ids.length) return null;
  const at = current === null ? -1 : ids.indexOf(current);
  if (at < 0) return ids[0] ?? null;
  return ids[Math.min(ids.length - 1, Math.max(0, at + step))] ?? null;
}

/** Whether the Working column is at its WIP limit: its header turns warn. */
export const atLimit = (count: number, limit: number | null) => limit !== null && count >= limit;
