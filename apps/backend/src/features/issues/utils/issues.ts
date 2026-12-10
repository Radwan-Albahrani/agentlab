// Issues: made, edited (each change in their history), moved between statuses, related, archived, in bulk. A change
// to an issue's assignee, status or archive also tells the pipeline (runs.ts); one to a linked issue goes to Linear.
import {
  ESTIMATES,
  PRIORITIES,
  actorKey,
  isClosedType,
  type Actor,
  type Assignee,
  type MoveCause,
  type Priority,
} from '@agentlab/core/docket-model';
import { and, desc, eq, inArray, or } from 'drizzle-orm';
import { DocketError, type Ctx } from '@/entry/docket/ctx.ts';
import type { Jobs } from '@/entry/docket/base.ts';
import { newId } from '@/core/utils/ids.ts';
import {
  actorOf,
  agentsOf,
  canRead,
  cap,
  need,
  ownerOf,
  whoKey,
  type BoardRow,
  type Level,
  type PersonWho,
  type Who,
} from '@/features/boards/index.ts';
import {
  history,
  issueLinear,
  issues,
  links,
  relations,
  subscribers,
  type LinearRef,
} from '@/features/issues/schema.ts';
import type { IssueRow, IssueValues } from '@/features/issues/types.ts';
import { NO_LINK } from './linear.ts';
import { log, nameOf } from './history.ts';
import { identifier } from './identifier.ts';
import { takeNumber } from './number.ts';
import { positionBefore } from './positions.ts';
import { prOf } from './pr.ts';

// An issue `who` may see (read) or change (work); one they may not know of is "No such issue." either way.
export function issueFor(
  ctx: Ctx,
  who: Who,
  ref: string,
  needed: 'read' | 'work',
): { issue: IssueRow; board: BoardRow } {
  const issue = ctx.issues.find(ref);
  if (!issue || issue.archived) throw new DocketError('No such issue.', 404);
  return { issue, board: need(ctx, who, issue, needed) };
}

export interface Fields {
  title?: string | undefined;
  body?: string | undefined;
  priority?: number | undefined;
  labels?: string[] | undefined;
  assignee?: Assignee | null | undefined;
  estimate?: number | null | undefined;
  due?: string | undefined;
  parent?: string | undefined;
  project?: string | undefined;
}
type Field = keyof Fields;
const FIELDS: Field[] = ['title', 'body', 'priority', 'labels', 'assignee', 'estimate', 'due', 'parent', 'project'];

// Who an issue on `board` may be for: someone on the board, or the agent of someone on it (in one of its companions'
// roles, as the agent last told Docket of them).
export function checkAssignee(ctx: Ctx, board: BoardRow, value: Assignee | null): Assignee | null {
  if (value === null) return null;
  if (value.kind === 'person') {
    if (!ctx.boards.roleOn(board, value.email)) throw new DocketError(`${value.email} is not on this board.`);
    return value;
  }
  const owner = ownerOf(ctx, value.agent);
  if (!owner) throw new DocketError(`No agent ${value.agent}.`);
  if (!ctx.boards.roleOn(board, owner)) throw new DocketError(`${value.agent}’s owner is not on this board.`);
  if (value.companion) {
    const known = ctx.companions.companionsOf([value.agent]).some((c) => c.handle === value.companion);
    if (!known) throw new DocketError(`${value.agent} has no companion @${value.companion}.`);
  }
  return value;
}

function parentOk(ctx: Ctx, board: BoardRow, issue: IssueRow | null, ref: string): string {
  if (!ref) return '';
  const parent = ctx.issues.find(ref);
  if (!parent || parent.board !== board.id || parent.id === issue?.id) {
    throw new DocketError('Not an issue it can be under.');
  }
  const seen = new Set<string>();
  for (let up = parent.id; up && !seen.has(up);) {
    if (up === issue?.id) throw new DocketError('That issue is under this one.');
    seen.add(up);
    up = ctx.db.select({ parent: issues.parent }).from(issues).where(eq(issues.id, up)).get()?.parent ?? '';
  }
  return parent.id;
}

// A field's value as the issue keeps it; DocketError when it can't be.
function checked(ctx: Ctx, board: BoardRow, issue: IssueRow | null, field: Field, value: unknown): unknown {
  const text = typeof value === 'string' ? value : '';
  switch (field) {
    case 'title': {
      const title = text.trim().replace(/\s+/g, ' ').slice(0, 300);
      if (!title) throw new DocketError('An issue needs a title.');
      return title;
    }
    case 'body':
      return text.slice(0, 50_000);
    case 'priority': {
      if (typeof value !== 'number' || !(PRIORITIES as readonly number[]).includes(value)) {
        throw new DocketError('Priority is 0 (none) to 4 (low).');
      }
      return value;
    }
    case 'labels': {
      const kept = new Map<string, string>();
      for (const v of Array.isArray(value) ? value : []) {
        const name = String(v).trim().replace(/\s+/g, ' ').slice(0, 60);
        if (name && !kept.has(name.toLowerCase())) kept.set(name.toLowerCase(), name);
      }
      return [...kept.values()].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase())).slice(0, 30);
    }
    case 'assignee':
      return checkAssignee(ctx, board, (value as Assignee | null | undefined) ?? null);
    case 'estimate': {
      if (value === null || value === undefined) return null;
      const scale: readonly number[] = ESTIMATES[board.estimates];
      if (typeof value !== 'number' || (!scale.includes(value) && value !== 0)) {
        throw new DocketError(`An estimate is one of ${scale.join(', ') || 'nothing (estimates are off)'}.`);
      }
      return value;
    }
    case 'due': {
      if (text && !/^\d{4}-\d{2}-\d{2}$/.test(text)) throw new DocketError('A due date is YYYY-MM-DD.');
      return text;
    }
    case 'parent':
      return parentOk(ctx, board, issue, text);
    case 'project': {
      const found = ctx.boards
        .projects(board.id)
        .find((p) => p.id === text || p.name.toLowerCase() === text.toLowerCase());
      if (text && !found) throw new DocketError('Not one of the board’s projects.');
      return found?.id ?? '';
    }
  }
}

// A field's value as one line of the history.
function said(ctx: Ctx, value: unknown): string {
  if (value === null || value === undefined) return '';
  if (Array.isArray(value)) return value.join(', ').slice(0, 200);
  if (typeof value === 'object') {
    const a = value as Actor;
    return a.kind === 'person' ? a.email : a.companion ? `${a.agent}/${a.companion}` : a.agent;
  }
  if (typeof value === 'string' && /^[a-f0-9]{16}$/.test(value)) {
    return ctx.issues.find(value)?.title ?? value;
  }
  return typeof value === 'string' || typeof value === 'number' ? String(value).slice(0, 200) : '';
}

export function subscribe(ctx: Ctx, issue: string, email: string, on = true, force = false): void {
  const row = ctx.db
    .select()
    .from(subscribers)
    .where(and(eq(subscribers.issue, issue), eq(subscribers.email, email)))
    .get();
  if (row && !force) return; // someone who unsubscribed stays so until they say otherwise
  ctx.db
    .insert(subscribers)
    .values({ issue, email, on })
    .onConflictDoUpdate({ target: [subscribers.issue, subscribers.email], set: { on } })
    .run();
}

function follower(ctx: Ctx, assignee: Assignee | null): string | undefined {
  if (!assignee) return undefined;
  return assignee.kind === 'person' ? assignee.email : ownerOf(ctx, assignee.agent);
}

// What an agent may do on a board when it makes issues there: its grant, but an agent with open issues on the board
// keeps what its owner's role allows when that is more.
function agentWorkLevel(ctx: Ctx, board: BoardRow, agent: string): Level | undefined {
  const granted = ctx.boards.agentLevel(board, agent);
  if (granted === 'work' || board.archived || !ctx.issues.hasOpenFor(board.id, agent)) return granted;
  // an owner who left, or only reads, gives it nothing more
  return cap(ctx.boards.roleOn(board, ownerOf(ctx, agent) ?? '')) ?? granted;
}

function canCreate(ctx: Ctx, who: Who, board: BoardRow): void {
  const ok =
    who.kind === 'person'
      ? ['owner', 'member'].includes(ctx.boards.roleOn(board, who.email) ?? '')
      : agentWorkLevel(ctx, board, who.agent) === 'work';
  if (!ok) {
    if (who.kind === 'person' && !ctx.boards.roleOn(board, who.email)) throw new DocketError('No such board.', 404);
    throw new DocketError('You can’t add issues to this board.', 403);
  }
}

export interface NewIssue extends Fields {
  title: string;
  status?: string | undefined;
}

export async function createIssue(
  ctx: Ctx,
  who: Who,
  board: BoardRow,
  input: NewIssue,
  opts: { creator?: Actor; linearId?: string } = {},
): Promise<IssueRow> {
  if (!opts.creator) canCreate(ctx, who, board);
  const status = input.status ? ctx.boards.status(board.id, input.status) : ctx.boards.roleStatus(board.id, 'backlog');
  if (!status) throw new DocketError('Not a status of this board.');
  if (!opts.linearId && isClosedType(status.type)) {
    throw new DocketError('New issues go in a status that is not done.');
  }
  const values: Record<string, unknown> = { title: checked(ctx, board, null, 'title', input.title) };
  for (const f of FIELDS)
    if (f !== 'title' && input[f] !== undefined) values[f] = checked(ctx, board, null, f, input[f]);
  const creator = opts.creator ?? actorOf(who);
  const now = ctx.now();
  const row: IssueRow = {
    id: newId(),
    board: board.id,
    number: takeNumber(ctx, board.id),
    title: values['title'] as string,
    body: (values['body'] as string | undefined) ?? '',
    status: status.id,
    position: positionBefore(ctx, board.id, status.id, undefined),
    priority: (values['priority'] as Priority | undefined) ?? 0,
    labels: (values['labels'] as string[] | undefined) ?? [],
    project: (values['project'] as string | undefined) ?? '',
    estimate: (values['estimate'] as number | null | undefined) ?? null,
    due: (values['due'] as string | undefined) ?? '',
    parent: (values['parent'] as string | undefined) ?? '',
    assignee:
      (values['assignee'] as Assignee | null | undefined) ??
      (who.kind === 'person' && !opts.creator ? actorOf(who) : null),
    creator,
    part: '',
    start: null,
    approved: null,
    archived: false,
    created: now,
    updated: now,
    entered: now,
    ...NO_LINK,
    linearId: opts.linearId ?? '',
    cycle: null,
    milestone: null,
  };
  // a person's own words; Linear's may be anyone's
  if (creator.kind === 'person' && !opts.linearId) row.approved = { by: creator.email, text: ctx.above.textOf(row) };
  ctx.issues.insert(row);
  log(ctx, row.id, 'created', actorKey(creator), '', status.name, row.title);
  if (creator.kind === 'person') subscribe(ctx, row.id, creator.email);
  const follows = follower(ctx, row.assignee);
  if (follows) subscribe(ctx, row.id, follows);
  if (
    row.assignee &&
    !(row.assignee.kind === 'person' && creator.kind === 'person' && row.assignee.email === creator.email)
  ) {
    await ctx.above.assigned(ctx, { ...row, assignee: null }, row, board, who);
  } else if (status.role === 'ready') {
    await ctx.above.moved(ctx, row, board, 'ready', who);
  }
  if (!opts.linearId) await ctx.above.pushLinear(ctx, board, row);
  return ctx.issues.get(row.id);
}

export async function editIssue(ctx: Ctx, who: Who, ref: string, values: Fields, by?: string): Promise<IssueRow> {
  const { issue, board } = issueFor(ctx, who, ref, 'work');
  return applyEdit(ctx, who, issue, board, values, by ?? whoKey(who));
}

// The change itself, for a person, an agent or the Linear sync (by: who the history names).
export async function applyEdit(
  ctx: Ctx,
  who: Who,
  issue: IssueRow,
  board: BoardRow,
  values: Fields,
  by: string,
  fromLinear = false,
): Promise<IssueRow> {
  const set: IssueValues = {};
  for (const f of FIELDS) {
    if (values[f] === undefined) continue;
    const value = checked(ctx, board, issue, f, values[f]);
    if (JSON.stringify(value) === JSON.stringify(issue[f])) continue;
    log(ctx, issue.id, 'edited', by, said(ctx, issue[f]), said(ctx, value), f);
    Object.assign(set, { [f]: value });
  }
  if (!Object.keys(set).length) return issue;
  if (('title' in set || 'body' in set) && who.kind === 'person' && !fromLinear) {
    set.approved = { by: who.email, text: ctx.above.textOf({ ...issue, ...set }) };
  }
  ctx.issues.save(issue.id, { ...set, updated: ctx.now() });
  const after = ctx.issues.get(issue.id);
  if ('assignee' in set) {
    const follows = follower(ctx, after.assignee);
    if (follows) subscribe(ctx, issue.id, follows);
    await ctx.above.assigned(ctx, issue, after, board, who);
  }
  if (!fromLinear) await ctx.above.pushLinear(ctx, board, after);
  return ctx.issues.get(issue.id);
}

export async function moveIssue(ctx: Ctx, who: Who, ref: string, statusId: string, before?: string): Promise<IssueRow> {
  const { issue, board } = issueFor(ctx, who, ref, 'work');
  if (who.kind === 'agent' && ctx.above.isRunning(ctx.above.runOf(ctx, issue))) {
    throw new DocketError('The agent is working on it: only its owner moves it now.');
  }
  return applyMove(ctx, who, issue, board, statusId, before, whoKey(who));
}

// The move itself; `cause`: who or what moved it (the history keeps it), a person or an agent unless the Linear sync.
export async function applyMove(
  ctx: Ctx,
  who: Who,
  issue: IssueRow,
  board: BoardRow,
  statusId: string,
  before: string | undefined,
  by: string,
  cause: MoveCause = who.kind,
): Promise<IssueRow> {
  const fromLinear = cause === 'linear';
  const to = ctx.boards.status(board.id, statusId);
  if (!to) throw new DocketError('Not a status of this board.');
  const beforeId = before ? ctx.issues.find(before)?.id : undefined;
  const now = ctx.now();
  const position = positionBefore(ctx, board.id, to.id, beforeId, issue.id);
  if (to.id === issue.status) {
    ctx.db.update(issues).set({ position }).where(eq(issues.id, issue.id)).run();
    log(ctx, issue.id, 'reordered', by, '', '', to.name);
    return ctx.issues.get(issue.id);
  }
  const from = ctx.boards.status(board.id, issue.status);
  ctx.db
    .update(issues)
    .set({ status: to.id, position, entered: now, updated: now })
    .where(eq(issues.id, issue.id))
    .run();
  log(ctx, issue.id, 'moved', by, from?.name ?? '', to.name, '', { cause });
  const after = ctx.issues.get(issue.id);
  await ctx.above.tellClosed(ctx, after, board, from, to, by);
  await ctx.above.moved(ctx, after, board, to.role, who, cause);
  if (!fromLinear) await ctx.above.pushLinear(ctx, board, after);
  return ctx.issues.get(issue.id);
}

export async function archiveIssue(ctx: Ctx, who: Who, ref: string): Promise<IssueRow> {
  const { issue } = issueFor(ctx, who, ref, 'work');
  ctx.db.update(issues).set({ archived: true, updated: ctx.now() }).where(eq(issues.id, issue.id)).run();
  log(ctx, issue.id, 'archived', whoKey(who));
  await ctx.above.archived(ctx, issue, who);
  return ctx.issues.get(issue.id);
}

// Who archived it last and when ('linear': it was archived in Linear).
function lastArchive(ctx: Ctx, issue: string): { by: string; at: number } {
  const row = ctx.db
    .select({ by: history.by, at: history.at })
    .from(history)
    .where(and(eq(history.issue, issue), eq(history.kind, 'archived')))
    .orderBy(desc(history.at), desc(history.id))
    .get();
  return row ?? { by: '', at: 0 };
}

// The board's archived issues, last archived first, with who archived them.
export function archivedOf(ctx: Ctx, board: BoardRow) {
  return ctx.db
    .select({
      id: issues.id,
      number: issues.number,
      title: issues.title,
      updated: issues.updated,
      linearKey: issueLinear.linearKey,
    })
    .from(issues)
    .leftJoin(issueLinear, eq(issueLinear.issue, issues.id))
    .where(and(eq(issues.board, board.id), eq(issues.archived, true)))
    .all()
    .map((i) => {
      const last = lastArchive(ctx, i.id);
      return {
        id: i.id,
        identifier: identifier(board, i),
        title: i.title,
        at: last.at || i.updated,
        by: last.by ? nameOf(ctx, last.by) : '',
        linear: last.by === 'linear',
      };
    })
    .sort((a, b) => b.at - a.at);
}

// An archived issue back on its board, as it was; one Linear archived is unarchived there (its sync would archive it
// again here).
export async function unarchiveIssue(ctx: Ctx, who: Who, ref: string): Promise<IssueRow> {
  const issue = ctx.issues.find(ref);
  if (!issue) throw new DocketError('No such issue.', 404);
  const board = need(ctx, who, issue, 'work');
  if (!issue.archived) return issue;
  if (lastArchive(ctx, issue.id).by === 'linear') {
    throw new DocketError('Linear archived it: unarchive it in Linear and it comes back here.');
  }
  ctx.db.update(issues).set({ archived: false, updated: ctx.now() }).where(eq(issues.id, issue.id)).run();
  log(ctx, issue.id, 'unarchived', whoKey(who));
  const after = ctx.issues.get(issue.id);
  const role = ctx.boards.status(board.id, after.status)?.role ?? null;
  if (role === 'ready') await ctx.above.moved(ctx, after, board, role, who);
  return ctx.issues.get(issue.id);
}

// Someone left a team board: their agents may no longer work its issues, so those runs stop and the issues go back to
// no one.
export async function dropAgentsOf(ctx: Ctx, who: PersonWho, board: BoardRow, email: string): Promise<void> {
  const theirs = agentsOf(ctx, email);
  if (!theirs.length) return;
  const by = whoKey(who);
  for (const issue of ctx.issues.where(and(eq(issues.board, board.id), inArray(issues.assigneeAgent, theirs)))) {
    await ctx.above.stopRun(ctx, issue, by, `its owner left ${board.name}`);
    await applyEdit(ctx, who, ctx.issues.get(issue.id), board, { assignee: null }, by);
  }
}

const KINDS = ['blocks', 'related', 'duplicate', 'blocked_by'] as const;

// A relation as Linear has them: blocks, blocked by (kept as the other blocks this one), related, duplicate. Each
// side's history says so, and Linear gets it on the next push.
export async function relate(
  ctx: Ctx,
  who: Who,
  ref: string,
  kind: (typeof KINDS)[number],
  otherRef: string,
): Promise<IssueRow> {
  const { issue, board } = issueFor(ctx, who, ref, 'work');
  const other = ctx.issues.find(otherRef);
  if (!other || other.archived || other.id === issue.id || !canRead(ctx, who, other)) {
    throw new DocketError('Pick another issue.');
  }
  if (other.board !== board.id) throw new DocketError('Relate it to an issue on the same board.');
  const [src, to] = kind === 'blocked_by' ? [other.id, issue.id] : [issue.id, other.id];
  const type = kind === 'blocked_by' ? 'blocks' : kind;
  const known = ctx.db
    .select()
    .from(relations)
    .where(
      and(
        eq(relations.gone, false),
        or(
          and(eq(relations.issue, src), eq(relations.type, type), eq(relations.to, to)),
          type === 'related'
            ? and(eq(relations.issue, to), eq(relations.type, 'related'), eq(relations.to, src))
            : undefined,
        ),
      ),
    )
    .get();
  if (!known) {
    ctx.db.insert(relations).values({ id: newId(), issue: src, type, to }).run();
    log(ctx, src, 'related', whoKey(who), type, identifier(board, ctx.issues.get(to)));
    log(ctx, to, 'related', whoKey(who), INVERSE[type], identifier(board, ctx.issues.get(src)));
    await ctx.above.pushLinear(ctx, board, ctx.issues.get(src));
  }
  return ctx.issues.get(issue.id);
}

const INVERSE = { blocks: 'blocked_by', duplicate: 'duplicated_by', related: 'related' } as const;

export async function unrelate(ctx: Ctx, who: Who, ref: string, relationId: string): Promise<IssueRow> {
  const { issue, board } = issueFor(ctx, who, ref, 'work');
  const gone = ctx.db.select().from(relations).where(eq(relations.id, relationId)).get();
  if (!gone || gone.gone || (gone.issue !== issue.id && gone.to !== issue.id)) {
    throw new DocketError('No such relation.');
  }
  if (!gone.issue || !gone.to) throw new DocketError('Linear keeps that one: change it there.');
  if (gone.linearId) ctx.db.update(relations).set({ gone: true }).where(eq(relations.id, gone.id)).run();
  else ctx.db.delete(relations).where(eq(relations.id, relationId)).run();
  log(ctx, gone.issue, 'unrelated', whoKey(who), gone.type, identifier(board, ctx.issues.get(gone.to)));
  log(ctx, gone.to, 'unrelated', whoKey(who), INVERSE[gone.type], identifier(board, ctx.issues.get(gone.issue)));
  if (gone.linearId) await ctx.above.pushLinear(ctx, board, ctx.issues.get(gone.issue));
  if (gone.type === 'blocks') await ctx.above.unblocked(ctx, gone.to);
  return ctx.issues.get(issue.id);
}

// The other end of a relation, or a parent, as people see it: an issue on the board, or one only Linear has.
export function refView(ctx: Ctx, id: string, ref: LinearRef | null) {
  const other = id ? ctx.issues.byId(id) : undefined;
  if (other) {
    const board = ctx.boards.byId(other.board);
    return {
      issue: other.id,
      identifier: board ? identifier(board, other) : other.id,
      title: other.title,
      state: ctx.boards.status(other.board, other.status)?.name ?? '',
      closed: ctx.above.closed(ctx, other),
      url: other.linearUrl,
    };
  }
  return {
    issue: '',
    identifier: ref?.identifier ?? '',
    title: ref?.title ?? '',
    state: ref?.state ?? '',
    closed: ['completed', 'canceled', 'duplicate'].includes(ref?.type ?? ''),
    url: ref?.url ?? '',
  };
}

const live = (r: typeof relations.$inferSelect) => !r.gone && (r.issue === '' || r.to === '' || r.issue !== r.to);

// Both ways, as Linear shows them.
export function relationsOf(ctx: Ctx, issue: string) {
  const out: (ReturnType<typeof refView> & {
    id: string;
    type: 'blocks' | 'blocked_by' | 'related' | 'duplicate' | 'duplicated_by';
  })[] = [];
  for (const r of ctx.db.select().from(relations).where(eq(relations.issue, issue)).all().filter(live)) {
    out.push({ id: r.id, type: r.type, ...refView(ctx, r.to, r.ref) });
  }
  for (const r of ctx.db.select().from(relations).where(eq(relations.to, issue)).all().filter(live)) {
    out.push({ id: r.id, type: INVERSE[r.type], ...refView(ctx, r.issue, r.ref) });
  }
  return out;
}

// The issue it duplicates, by identifier ('' : none).
export function duplicateOf(ctx: Ctx, issue: string): string {
  return duplicatesOf(ctx, [issue]).get(issue) ?? '';
}

// duplicateOf for many issues at once, by issue id (only those that duplicate one): each one's first live 'duplicate'
// relation, as relationsOf lists them.
export function duplicatesOf(ctx: Ctx, issueIds: string[]): Map<string, string> {
  const out = new Map<string, string>();
  const rows = ctx.db
    .select()
    .from(relations)
    .where(and(inArray(relations.issue, issueIds), eq(relations.type, 'duplicate')))
    .all()
    .filter(live);
  for (const r of rows) {
    if (!out.has(r.issue)) out.set(r.issue, refView(ctx, r.to, r.ref).identifier);
  }
  return out;
}

// --- links: pull requests and other URLs, as Linear's attachments ------------------------------------------------

export async function addLink(ctx: Ctx, who: Who, ref: string, url: string, title: string): Promise<IssueRow> {
  const { issue, board } = issueFor(ctx, who, ref, 'work');
  if (!/^https?:\/\//.test(url)) throw new DocketError('A link is an http(s) URL.');
  if ((ctx.issues.linksOf([issue.id]).get(issue.id) ?? []).some((l) => l.url === url))
    throw new DocketError('It has that link.');
  const pr = prOf(url);
  const name = title.trim() || (pr ? `${pr.repo}#${pr.number}` : url);
  ctx.db
    .insert(links)
    .values({ id: newId(), issue: issue.id, url, title: name, pr, by: whoKey(who), at: ctx.now() })
    .run();
  log(ctx, issue.id, 'linked', whoKey(who), '', name, url);
  await ctx.above.pushLinear(ctx, board, issue);
  return ctx.issues.get(issue.id);
}

export async function removeLink(ctx: Ctx, who: Who, ref: string, linkId: string): Promise<IssueRow> {
  const { issue, board } = issueFor(ctx, who, ref, 'work');
  const link = ctx.db.select().from(links).where(eq(links.id, linkId)).get();
  if (!link || link.gone || link.issue !== issue.id) throw new DocketError('No such link.');
  if (link.linearId) ctx.db.update(links).set({ gone: true }).where(eq(links.id, link.id)).run();
  else ctx.db.delete(links).where(eq(links.id, link.id)).run();
  log(ctx, issue.id, 'unlinked', whoKey(who), link.title, '', link.url);
  if (link.linearId) await ctx.above.pushLinear(ctx, board, issue);
  return ctx.issues.get(issue.id);
}

export function linksOf(ctx: Ctx, issue: string) {
  return (ctx.issues.linksOf([issue]).get(issue) ?? []).map((l) => ({
    id: l.id,
    url: l.url,
    title: l.title,
    pr: l.pr,
    by: nameOf(ctx, l.by),
    at: l.at,
    linear: l.linearId !== '',
  }));
}

export interface BulkValues {
  status?: string | undefined;
  priority?: number | undefined;
  assignee?: Assignee | null | undefined;
  estimate?: number | null | undefined;
  due?: string | undefined;
  project?: string | undefined;
  addLabels?: string[] | undefined;
  removeLabels?: string[] | undefined;
  archive?: true | undefined;
}

// The service's jobs with the ones that change something held until `send` (after a commit; never after a rollback).
// A held call answers at once, so a change in a transaction never waits on the queue: nothing else runs inside it.
function heldJobs(jobs: Jobs): { jobs: Jobs; send: () => Promise<void> } {
  const held: (() => Promise<unknown>)[] = [];
  const later = (call: () => Promise<unknown>): Promise<void> => {
    held.push(call);
    return Promise.resolve();
  };
  return {
    jobs: {
      dispatch: (d) => later(() => jobs.dispatch(d)),
      notify: (d) => later(() => jobs.notify(d)),
      mergeOk: (runId, by, delayMs) => later(() => jobs.mergeOk(runId, by, delayMs)),
      undoMerge: async (runId) => {
        await later(() => jobs.undoMerge(runId));
        return true;
      },
      linearPush: (board, issue) => later(() => jobs.linearPush(board, issue)),
      linearSchedule: (board, on) => later(() => jobs.linearSchedule(board, on)),
      linearImport: (board, person) => jobs.linearImport(board, person),
      linearRepair: (board) => jobs.linearRepair(board),
      runStuck: (runId, atMs) => later(() => jobs.runStuck(runId, atMs)),
      ofIssue: (issue) => jobs.ofIssue(issue),
      list: (state) => jobs.list(state),
      find: (id) => jobs.find(id),
      retry: (id) => jobs.retry(id),
      dismiss: (id) => jobs.dismiss(id),
      failedFor: (agents) => jobs.failedFor(agents),
      cancelFor: (board, ids, by) => jobs.cancelFor(board, ids, by),
    },
    send: async () => {
      for (const call of held) await call();
    },
  };
}

// One change to many issues, all or none: every value is checked on every issue first, then every issue changes in
// one transaction, and what they queue (runs started or stopped, notices, Linear pushes) goes once it committed.
export async function bulk(ctx: Ctx, who: Who, refs: string[], values: BulkValues): Promise<IssueRow[]> {
  const picked = refs.map((r) => issueFor(ctx, who, r, 'work'));
  for (const { issue, board } of picked) {
    if (values.status !== undefined && !ctx.boards.status(board.id, values.status)) {
      throw new DocketError('Not a status of this board.');
    }
    for (const f of ['priority', 'assignee', 'estimate', 'due', 'project'] as const) {
      if (values[f] !== undefined) checked(ctx, board, issue, f, values[f]);
    }
  }
  ctx.people.syncPeople(); // the cluster's new people in first: a rollback must not take the rows it remembers adding
  const held = heldJobs(ctx.jobs);
  const inside = { ...ctx, jobs: held.jobs };
  ctx.db.$client.run('begin immediate');
  let out: IssueRow[];
  try {
    out = await bulkChange(inside, who, picked, values);
    ctx.db.$client.run('commit');
  } catch (error) {
    ctx.db.$client.run('rollback');
    throw error;
  }
  await held.send();
  return out;
}

async function bulkChange(
  ctx: Ctx,
  who: Who,
  picked: { issue: IssueRow; board: BoardRow }[],
  values: BulkValues,
): Promise<IssueRow[]> {
  const out: IssueRow[] = [];
  for (const { issue, board } of picked) {
    let now = issue;
    if (values.status !== undefined && values.status !== now.status) {
      now = await applyMove(ctx, who, now, board, values.status, undefined, whoKey(who));
    }
    const edits: Fields = {};
    for (const f of ['priority', 'assignee', 'estimate', 'due', 'project'] as const) {
      if (values[f] !== undefined) Object.assign(edits, { [f]: values[f] });
    }
    if (values.addLabels || values.removeLabels) {
      const gone = new Set((values.removeLabels ?? []).map((l) => l.toLowerCase()));
      edits.labels = [...now.labels.filter((l) => !gone.has(l.toLowerCase())), ...(values.addLabels ?? [])];
    }
    if (Object.keys(edits).length) now = await applyEdit(ctx, who, now, board, edits, whoKey(who));
    if (values.archive) now = await archiveIssue(ctx, who, now.id);
    out.push(now);
  }
  return out;
}

export function setSubscribed(ctx: Ctx, who: Who, ref: string, on: boolean): IssueRow {
  if (who.kind !== 'person') throw new DocketError('Only people follow issues.');
  const { issue } = issueFor(ctx, who, ref, 'read');
  subscribe(ctx, issue.id, who.email, on, true);
  return issue;
}
