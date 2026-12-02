import type {
  Docket,
  DocketCard,
  DocketLogEntry,
  DocketPriority,
  DocketRelation,
  DocketStage,
  DocketStatus,
  DocketStatusType,
  DocketWaits,
} from '../api/types';
import { span } from './format';

// Docket's pure logic: statuses and their marks, priorities, filters, list grouping and sorting, the optimistic move
// the board shows before the agent answers, @mentions, relations, due dates and the history's lines.

export const STATUS_TYPES: DocketStatusType[] = ['backlog', 'unstarted', 'started', 'completed', 'canceled'];

type Ordered = Pick<DocketStatus, 'type' | 'position'>;

/** Statuses as Linear shows them: by type, then their position within it. */
export const orderStatuses = <S extends Ordered>(list: S[]): S[] =>
  [...list].sort((a, b) => STATUS_TYPES.indexOf(a.type) - STATUS_TYPES.indexOf(b.type) || a.position - b.position);

export const isClosedType = (t: DocketStatusType) => t === 'completed' || t === 'canceled';

export type StatusShape = 'dashed' | 'empty' | 'pie' | 'check' | 'cross';

/** How a status's icon looks: backlog dashed, unstarted empty, started a pie (review further along), completed a
 * check, canceled a cross. */
export function statusMark(s: Pick<DocketStatus, 'type' | 'role'>): { shape: StatusShape; fill: number } {
  switch (s.type) {
    case 'backlog':
      return { shape: 'dashed', fill: 0 };
    case 'unstarted':
      return { shape: 'empty', fill: 0 };
    case 'started':
      return { shape: 'pie', fill: s.role === 'review' ? 0.75 : 0.5 };
    case 'completed':
      return { shape: 'check', fill: 1 };
    default:
      return { shape: 'cross', fill: 1 };
  }
}

/** The picker's order, Linear's: No priority, Urgent, High, Medium, Low. */
export const PRIORITIES: DocketPriority[] = [0, 1, 2, 3, 4];
export type Priority = DocketPriority;
export const PRIORITY_LABEL: Record<Priority, string> = { 0: 'No priority', 1: 'Urgent', 2: 'High', 3: 'Medium', 4: 'Low' };
/** Urgent first, no priority last. */
export const priorityRank = (p: number) => (p === 0 ? 5 : p);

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
export const isRunning = (c: Pick<DocketCard, 'stage'>) => RUNNING.has(c.stage);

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

/** How long it has sat in its status, in its largest unit: "3 d", "5 h", "12 min". */
export const ageIn = (c: DocketCard, now: number) =>
  span(now - c.entered)
    .split(' ')
    .slice(0, 2)
    .join(' ');

/** The issue `ref` names: its id or its identifier (ENG-12, any case). */
export const findCard = (cards: DocketCard[], ref: string | null) =>
  ref === null ? undefined : cards.find((c) => c.id === ref || c.identifier.toLowerCase() === ref.toLowerCase());

export interface Filters {
  status: string;
  priority: Priority | null;
  label: string;
  assignee: string; // a person's id, 'none' for no one
  agent: '' | 'yes' | 'no';
  waits: DocketWaits;
  q: string;
}

export const NO_FILTERS: Filters = { status: '', priority: null, label: '', assignee: '', agent: '', waits: '', q: '' };
/** My issues: the ones assigned to the owner. */
export const MINE: Filters = { ...NO_FILTERS, assignee: 'owner' };

/** How many filters are on (the search not counted: it shows in its own field). */
export const filtersOn = (f: Filters) =>
  [f.status, f.priority !== null, f.label, f.assignee, f.agent, f.waits].filter(Boolean).length;

export function matches(c: DocketCard, f: Filters): boolean {
  if (f.status && c.status !== f.status) return false;
  if (f.priority !== null && c.priority !== f.priority) return false;
  if (f.label && !c.labels.some((l) => l.toLowerCase() === f.label.toLowerCase())) return false;
  if (f.assignee && (f.assignee === 'none' ? c.assignee !== null : c.assignee?.id !== f.assignee)) return false;
  if (f.agent && c.agent !== (f.agent === 'yes')) return false;
  if (f.waits && c.waits_on !== f.waits) return false;
  const q = f.q.trim().toLowerCase();
  if (!q) return true;
  return [c.title, c.identifier, c.linear_key, ...c.labels].some((s) => s.toLowerCase().includes(q));
}

export const byPosition = (a: DocketCard, b: DocketCard) => a.position - b.position;

/** A status's cards in their order. */
export const columnCards = (cards: DocketCard[], status: string) => cards.filter((c) => c.status === status).sort(byPosition);

export type GroupBy = 'status' | 'priority' | 'assignee' | 'label';
export type SortBy = 'manual' | 'priority' | 'updated' | 'created' | 'due';

export interface Group {
  key: string;
  label: string;
  cards: DocketCard[];
  status?: DocketStatus; // the status it lists, grouped by status
}

const sorter = (sort: SortBy, statuses: DocketStatus[]) => {
  const at = new Map(statuses.map((s, i) => [s.id, i]));
  const manual = (a: DocketCard, b: DocketCard) => (at.get(a.status) ?? 99) - (at.get(b.status) ?? 99) || byPosition(a, b);
  const sorts: Record<SortBy, (a: DocketCard, b: DocketCard) => number> = {
    manual,
    priority: (a, b) => priorityRank(a.priority) - priorityRank(b.priority) || manual(a, b),
    updated: (a, b) => b.updated - a.updated,
    created: (a, b) => b.created - a.created,
    // no due date last
    due: (a, b) => (a.due || '9999').localeCompare(b.due || '9999') || manual(a, b),
  };
  return sorts[sort];
};

/** The list's groups in their order, each sorted. By status every open status shows (each says what it holds) and a
 * closed one only when it has issues; the other groupings leave empty groups out. An issue with two labels is under
 * both. */
export function groupCards(cards: DocketCard[], by: GroupBy, sort: SortBy, statuses: DocketStatus[]): Group[] {
  const ordered = orderStatuses(statuses);
  const sorted = [...cards].sort(sorter(sort, ordered));
  if (by === 'status')
    return ordered
      .map((s) => ({ key: s.id, label: s.name, status: s, cards: sorted.filter((c) => c.status === s.id) }))
      .filter((g) => g.cards.length || !isClosedType(g.status.type));
  if (by === 'priority')
    return [1, 2, 3, 4, 0]
      .map((p) => ({ key: String(p), label: PRIORITY_LABEL[p as Priority], cards: sorted.filter((c) => c.priority === p) }))
      .filter((g) => g.cards.length);
  const groups = new Map<string, Group>();
  const put = (key: string, label: string, c: DocketCard) => {
    const g = groups.get(key) ?? { key, label, cards: [] };
    g.cards.push(c);
    groups.set(key, g);
  };
  for (const c of sorted) {
    if (by === 'assignee') put(c.assignee?.id ?? '', c.assignee ? assigneeName(c.assignee) : 'No assignee', c);
    else if (c.labels.length) for (const l of c.labels) put(l.toLowerCase(), l, c);
    else put('', 'No label', c);
  }
  // the owner first, no one last; labels A to Z
  const weight = (g: Group) => (g.key === '' ? 2 : g.key === 'owner' && by === 'assignee' ? 0 : 1);
  return [...groups.values()].sort((a, b) => weight(a) - weight(b) || a.label.localeCompare(b.label));
}

/** A person as the board names them: the owner is "You". */
export const assigneeName = (a: { id: string; name: string }) => (a.id === 'owner' ? 'You' : a.name || a.id);

/** Where a card sits: its status and the card after it (null: last), so a move can be put back. */
export function placeOf(cards: DocketCard[], id: string): { status: string; before: string | null } | null {
  const card = cards.find((c) => c.id === id);
  if (!card) return null;
  const order = columnCards(cards, card.status).map((c) => c.id);
  return { status: card.status, before: order[order.indexOf(id) + 1] ?? null };
}

/** Which card a drag moved from `old` to `next` (the same cards): the one whose removal leaves both orders alike. */
export function movedIn(old: string[], next: string[]): string | null {
  const without = (order: string[], id: string) => order.filter((x) => x !== id).join('\n');
  return next.find((id, i) => old[i] !== id && without(old, id) === without(next, id)) ?? null;
}

/** The card after `id` in a new order (null: it is last): what a move sends as `before`. */
export const beforeIn = (order: string[], id: string) => order[order.indexOf(id) + 1] ?? null;

/** The board as it looks once `id` moved to `status` before `before` (null: the end), as the agent will place it:
 * halfway between its new neighbours. */
export function moveCard(cards: DocketCard[], id: string, status: string, before: string | null, now: number): DocketCard[] {
  const peers = columnCards(cards, status).filter((c) => c.id !== id);
  const at = before === null ? -1 : peers.findIndex((c) => c.id === before);
  let position: number;
  if (at < 0) position = (peers.at(-1)?.position ?? 0) + 1;
  else {
    const hi = peers[at]?.position ?? 0;
    const lo = at > 0 ? (peers[at - 1]?.position ?? hi - 2) : hi - 2;
    position = (lo + hi) / 2;
  }
  return cards.map((c) =>
    c.id === id ? { ...c, status, position, entered: c.status === status ? c.entered : now, updated: now } : c,
  );
}

/** The next card's id `step` places from `current` in `ids` (the first when none is focused), held at the ends. */
export function stepFocus(ids: string[], current: string | null, step: number): string | null {
  if (!ids.length) return null;
  const at = current === null ? -1 : ids.indexOf(current);
  if (at < 0) return ids[0] ?? null;
  return ids[Math.min(ids.length - 1, Math.max(0, at + step))] ?? null;
}

/** Whether the working status is at its WIP limit: its header turns warn. */
export const atLimit = (count: number, limit: number | null) => limit !== null && count >= limit;

// --- selection and bulk edits ---------------------------------------------------------------------------------------

/** `selected` with `id` put in, or taken out when it was there. */
export const toggleIn = (selected: string[], id: string) =>
  selected.includes(id) ? selected.filter((x) => x !== id) : [...selected, id];

/** Shift-select: every card from `anchor` to `id` in the shown order added to `selected` (just `id` with no anchor). */
export function selectRange(order: string[], selected: string[], anchor: string | null, id: string): string[] {
  const a = anchor === null ? -1 : order.indexOf(anchor);
  const b = order.indexOf(id);
  if (a < 0 || b < 0) return selected.includes(id) ? selected : [...selected, id];
  const span = order.slice(Math.min(a, b), Math.max(a, b) + 1);
  return [...selected, ...span.filter((x) => !selected.includes(x))];
}

/** What a key like S or P changes: the selected cards, else the one under the cursor. */
export const targetsOf = (selected: string[], cursor: string | null) => (selected.length ? selected : cursor ? [cursor] : []);

/** One change to many cards, as op `bulk` takes it. */
export interface BulkValues {
  status?: string;
  priority?: Priority;
  assignee?: { id: string; name: string } | null;
  add_labels?: string[];
  remove_labels?: string[];
  agent?: boolean;
  persona?: string;
  estimate?: number | null;
  due?: string;
  archive?: boolean;
}

/** The board as it looks once `values` changed the cards `ids`: shown before the agent answers. A status change puts
 * each card at the end of its new status. */
export function bulkShown(cards: DocketCard[], ids: string[], v: BulkValues, now: number): DocketCard[] {
  let out = v.archive ? cards.filter((c) => !ids.includes(c.id)) : cards;
  if (v.status !== undefined) {
    const to = v.status;
    for (const id of ids) if (out.find((c) => c.id === id)?.status !== to) out = moveCard(out, id, to, null, now);
  }
  const gone = new Set((v.remove_labels ?? []).map((l) => l.toLowerCase()));
  return out.map((c) => {
    if (!ids.includes(c.id)) return c;
    const next = { ...c, updated: now };
    if (v.priority !== undefined) next.priority = v.priority;
    if (v.assignee !== undefined) next.assignee = v.assignee;
    if (v.estimate !== undefined) next.estimate = v.estimate;
    if (v.due !== undefined) next.due = v.due;
    if (v.agent !== undefined) {
      next.agent = v.agent;
      next.persona = v.agent ? (v.persona ?? '') : '';
    }
    if (v.add_labels || v.remove_labels) {
      const kept = c.labels.filter((l) => !gone.has(l.toLowerCase()));
      const added = (v.add_labels ?? []).filter((l) => !kept.some((k) => k.toLowerCase() === l.toLowerCase()));
      next.labels = [...kept, ...added];
    }
    return next;
  });
}

/** The labels every one of `cards` has (what a bulk label picker shows as ticked). */
export function sharedLabels(cards: DocketCard[]): string[] {
  const [first, ...rest] = cards;
  if (!first) return [];
  return first.labels.filter((l) => rest.every((c) => c.labels.some((x) => x.toLowerCase() === l.toLowerCase())));
}

/** What a label pick changed over the shared labels: the names to add and to take off. */
export function labelChange(shared: string[], next: string[]): Pick<BulkValues, 'add_labels' | 'remove_labels'> {
  const low = (list: string[]) => new Set(list.map((l) => l.toLowerCase()));
  const had = low(shared);
  const now = low(next);
  return {
    add_labels: next.filter((l) => !had.has(l.toLowerCase())),
    remove_labels: shared.filter((l) => !now.has(l.toLowerCase())),
  };
}

// --- views ----------------------------------------------------------------------------------------------------------

/** The built-in views before the saved ones: everything, and Linear's My issues (assigned to the owner). */
export const ALL_ISSUES = 'all';
export const MY_ISSUES = 'mine';

const str = (v: unknown) => (typeof v === 'string' ? v : '');

/** A saved view's filters as the page uses them; what it does not set stays off. */
export function viewFilters(saved: Record<string, unknown> | undefined): Filters {
  const f = saved ?? {};
  const labels = Array.isArray(f.labels) ? f.labels.filter((x): x is string => typeof x === 'string') : [];
  const priority = PRIORITIES.find((p) => p === f.priority) ?? null;
  const agent = f.agent === 'yes' || f.agent === 'no' ? f.agent : '';
  const waits = f.waits === 'you' || f.waits === 'someone' || f.waits === 'stuck' ? f.waits : '';
  return {
    ...NO_FILTERS,
    status: str(f.status),
    priority,
    label: str(f.label) || (labels[0] ?? ''),
    assignee: str(f.assignee),
    agent,
    waits,
    q: str(f.q),
  };
}

/** The filters as a view keeps them: only those that are on. */
export function savedFilters(f: Filters): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(f)) if (v !== null && v !== '') out[k] = typeof v === 'string' ? v.trim() : v;
  return out;
}

export const sameFilters = (a: Filters, b: Filters) => JSON.stringify(savedFilters(a)) === JSON.stringify(savedFilters(b));

// --- @mentions ------------------------------------------------------------------------------------------------------

export interface Mentionable {
  id: string;
  handle: string;
  name: string;
  kind: 'person' | 'persona' | 'agent';
  color?: string;
  role?: string;
}

/** Who an @ can name: the people (the owner first), the companions, then the agent itself. */
export function mentionables(d: Pick<Docket, 'people' | 'personas' | 'agent'>): Mentionable[] {
  return [
    ...d.people.map((p) => ({ id: p.id, handle: p.handle, name: p.me ? `${p.name} (you)` : p.name, kind: 'person' as const })),
    ...d.personas.map((p) => ({
      id: p.id,
      handle: p.handle,
      name: p.name,
      kind: 'persona' as const,
      color: p.color,
      role: p.role,
    })),
    { id: d.agent, handle: d.agent, name: 'The agent', kind: 'agent' as const },
  ].filter((m) => m.handle);
}

/** The @word the caret is in: where its @ is and what follows it, or null when the caret is not in one. */
export function mentionQuery(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, caret);
  const m = /(^|[\s([{])@([\w.-]{0,40})$/.exec(before);
  if (!m) return null;
  const query = m[2] ?? '';
  return { start: caret - query.length - 1, query };
}

/** Who an @query names, best first: a handle that starts with it, then a name with a word that does. */
export function matchMentions(list: Mentionable[], query: string, max = 8): Mentionable[] {
  const q = query.toLowerCase();
  const handle = list.filter((m) => m.handle.toLowerCase().startsWith(q));
  const named = list.filter(
    (m) =>
      !handle.includes(m) &&
      m.name
        .toLowerCase()
        .split(/[\s()]+/)
        .filter(Boolean)
        .some((w) => w.startsWith(q)),
  );
  return [...handle, ...named].slice(0, max);
}

/** The text once `@handle ` replaces the @query from `start` to `caret`, and where the caret goes. */
export function insertMention(text: string, start: number, caret: number, handle: string): { text: string; caret: number } {
  const rest = text.slice(caret);
  const word = `@${handle}${rest.startsWith(' ') ? '' : ' '}`;
  return { text: text.slice(0, start) + word + rest, caret: start + word.length + (rest.startsWith(' ') ? 1 : 0) };
}

// --- relations, due dates -------------------------------------------------------------------------------------------

export const RELATION_LABEL: Record<DocketRelation['type'], string> = {
  blocks: 'Blocks',
  blocked_by: 'Blocked by',
  related: 'Related to',
  duplicate: 'Duplicate of',
  duplicated_by: 'Duplicated by',
};
/** The kinds one adds (Duplicated by is the other issue's Duplicate of). */
export const RELATION_KINDS = ['blocks', 'blocked_by', 'related', 'duplicate'] as const;

/** A day as YYYY-MM-DD in the reader's own time zone. */
export function ymd(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function addDays(day: string, n: number): string {
  const [y = 0, m = 1, d = 1] = day.split('-').map(Number);
  return ymd(new Date(y, m - 1, d + n));
}

/** A due date's state: overdue once its day has passed, soon from two days before it. */
export function dueState(due: string, today: string): '' | 'overdue' | 'soon' {
  if (!due) return '';
  if (due < today) return 'overdue';
  return due <= addDays(today, 2) ? 'soon' : '';
}

/** Monday next week, Linear's "Next week". */
export function nextWeek(today: string): string {
  const [y = 0, m = 1, d = 1] = today.split('-').map(Number);
  const day = new Date(y, m - 1, d).getDay();
  return addDays(today, (8 - day) % 7 || 7);
}

// --- the history ----------------------------------------------------------------------------------------------------

const FIELD: Record<string, string> = {
  title: 'the title',
  body: 'the description',
  priority: 'the priority',
  labels: 'the labels',
  assignee: 'the assignee',
  estimate: 'the estimate',
  due: 'the due date',
  parent: 'the parent',
  project: 'the repository',
  persona: 'the companion',
};

// a relation as the history says it was made (it is kept on the side that blocks or duplicates)
const RELATED: Record<string, string> = { blocks: 'as blocking', related: 'as related to', duplicate: 'as a duplicate of' };

/** Who did it, as the history names them. */
export function byName(by: string): string {
  if (by === 'owner' || by === '') return 'You';
  if (by === 'pipeline' || by === 'agent') return 'The agent';
  if (by === 'linear') return 'Linear';
  return by.charAt(0).toUpperCase() + by.slice(1);
}

/** One line of the history ("You moved it from Ready to Working"), or null for what the timeline shows otherwise (a
 * comment) or not at all (a reorder). `status` names a status id, `issue` an issue id. */
export function historyLine(
  e: DocketLogEntry,
  status: (id: string) => string,
  issue: (id: string) => string,
): { icon: string; text: string } | null {
  const who = byName(e.by);
  switch (e.kind) {
    case 'created':
      return { icon: 'plus', text: `${who} created it${e.to ? ` in ${status(e.to)}` : ''}` };
    case 'moved':
      return { icon: 'next', text: `${who} moved it from ${status(e.from)} to ${status(e.to)}` };
    case 'edited': {
      const field = FIELD[e.detail] ?? e.detail;
      if (e.detail === 'body' || e.detail === 'title') return { icon: 'edit', text: `${who} changed ${field}` };
      if (e.detail === 'priority') {
        const n = Number(e.to);
        const p = PRIORITIES.includes(n as Priority) ? PRIORITY_LABEL[n as Priority] : e.to;
        return { icon: 'sort', text: `${who} set the priority to ${p}` };
      }
      if (e.detail === 'parent')
        return { icon: 'layers', text: e.to ? `${who} put it under ${issue(e.to)}` : `${who} took it out of its parent` };
      return { icon: 'edit', text: e.to ? `${who} set ${field} to ${e.to}` : `${who} cleared ${field}` };
    }
    case 'assigned':
      return { icon: 'bot', text: `${who} assigned it to the agent${e.detail ? ` as ${e.detail}` : ''}` };
    case 'unassigned':
      return { icon: 'bot', text: `${who} took it off the agent` };
    case 'archived':
      return { icon: 'trash', text: `${who} archived it` };
    case 'stage':
      return { icon: 'history', text: `${stageLabel(e.to as DocketStage) || 'Idle'}${e.detail ? `: ${e.detail}` : ''}` };
    case 'asked':
      return { icon: 'alert', text: `The agent asked you: ${e.detail}` };
    case 'decided':
      return { icon: 'check', text: `${who} decided: ${e.detail}` };
    case 'related':
      return { icon: 'layers', text: `${who} marked it ${RELATED[e.from] ?? `${e.from} to`} ${issue(e.to)}` };
    case 'unrelated':
      return { icon: 'layers', text: `${who} removed a relation to ${issue(e.to)}` };
    case 'asked_companion':
      return { icon: 'chat', text: `${who} asked ${e.detail || 'a companion'}` };
    case 'steered':
      return { icon: 'chat', text: `${who} told the run: ${e.detail}` };
    case 'sync':
      return { icon: 'refresh', text: `Linear: ${e.detail}` };
    case 'conflict':
      return { icon: 'alert', text: `Conflict with Linear: ${e.detail}` };
    case 'commented':
    case 'comment_deleted':
    case 'reordered':
      return null;
    default:
      return { icon: 'history', text: e.detail || e.kind };
  }
}
