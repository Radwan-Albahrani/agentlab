// Pulling from Linear: every change of a board's team taken as Linear has it, and the re-sync of every linked issue.
import { ESTIMATES, type Assignee } from '@agentlab/core/docket-model';
import { and, eq, isNull, or } from 'drizzle-orm';
import { ownerOf, type BoardRow, type IssueRow, type PersonWho } from '../../../docket/access.ts';
import { archived, assigned, isRunning, pushLinear, runOf, unblocked } from '../../runs/docket/index.ts';
import type { Ctx } from '../../../entry/docket/ctx.ts';
import { issueById, issueOfLinear, newId, saveIssue } from '../../../docket/db/rows.ts';
import {
  comments,
  history,
  issueLinear,
  issues,
  links,
  projects,
  reactions,
  relations,
  type LinearPerson,
  type LinearRepair,
  type LinearSettings,
} from '../../../docket/db/schema.ts';
import { actorName, log } from '../../../docket/history.ts';
import { authorKey, insertComment, tellFollowers, type CommentRow } from '../../../docket/thread.ts';
import { statusById } from '../../boards/index.ts';
import { applyEdit, applyMove, createIssue, subscribe } from '../../issues/index.ts';
import type { LinearCommentRow, LinearIssue } from '../linear.client.ts';
import { linearTrouble } from './linear-parse.ts';
import { isOurs, markPending, saveSettings } from '../../../docket/db/linear.ts';
import { pulled, REPAIR_VERSION } from './store.ts';
import { apiFor, fresh, type LinearDeps } from './deps.ts';
import { keyOwner, memberOf, meOf } from './people.ts';
import { statusFor } from './states.ts';

const FIRST_PULL_DAYS = 90;
const OVERLAP_MS = 2 * 60_000;
const FRESH_MS = 15 * 60_000; // a Linear comment older than this is history: nobody is told of it

function since(settings: LinearSettings, now: number, all: boolean): string {
  // two minutes back from the last change seen, for Linear's clock and late writes; taking one twice changes nothing
  if (settings.cursor) return new Date(settings.cursor - OVERLAP_MS).toISOString();
  return new Date(all ? 0 : now - FIRST_PULL_DAYS * 86_400_000).toISOString();
}

// One pull: every issue of the team (and label) Linear changed since the last one; the first takes the last 90 days,
// or the whole team when `all` (an import), saying how far it got to `progress`.
export async function pull(
  ctx: Ctx,
  deps: LinearDeps,
  boardId: string,
  opts: { all?: boolean; progress?: (done: number, total: number) => Promise<void> } = {},
): Promise<number> {
  const board = fresh(ctx, boardId);
  if (!board.linear.on || !board.linear.team) return 0;
  const api = apiFor(deps, board);
  let changed: LinearIssue[];
  try {
    changed = await api.issuesSince(
      board.linear.team,
      board.linear.label,
      since(board.linear, ctx.now(), opts.all === true),
    );
  } catch (error) {
    saveSettings(ctx.db, board.id, { ...board.linear, state: 'error', note: String(error).slice(0, 300) });
    throw error;
  }
  let cursor = board.linear.cursor;
  let done = 0;
  let taken = 0;
  await opts.progress?.(0, changed.length);
  const me = await meOf(ctx, api, board);
  const sorted = changed.sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt));
  for (const remote of sorted) {
    if (await take(ctx, board, remote, me, !opts.all)) taken++;
    cursor = Math.max(cursor, Date.parse(remote.updatedAt));
    await opts.progress?.(++done, changed.length);
  }
  for (const remote of sorted) await takeRelations(ctx, board, remote); // once every issue of the pull is here
  saveSettings(ctx.db, board.id, {
    ...fresh(ctx, board.id).linear,
    cursor,
    at: ctx.now(),
    state: 'ok',
    note: '',
  });
  return taken;
}

function setRepair(ctx: Ctx, boardId: string, repair: LinearRepair): void {
  const board = fresh(ctx, boardId);
  saveSettings(ctx.db, board.id, { ...board.linear, repair });
}

// A re-sync of every issue linked to Linear: each read again and taken as a pull takes it (status, assignee, links,
// relations, parent, comments, history), so taking it twice changes nothing and no issue is made twice. `progress`
// hears how far it got; the board shows it too ("Re-syncing 340 of 1,214").
export async function repair(
  ctx: Ctx,
  deps: LinearDeps,
  boardId: string,
  progress: (done: number, total: number) => Promise<void> = () => Promise.resolve(),
): Promise<{ total: number; changed: number }> {
  const board = fresh(ctx, boardId);
  if (!board.linear.on || !board.linear.team) return { total: 0, changed: 0 };
  const api = apiFor(deps, board);
  const ids = ctx.db
    .select({ linearId: issueLinear.linearId })
    .from(issues)
    .innerJoin(issueLinear, eq(issueLinear.issue, issues.id))
    .where(eq(issues.board, board.id))
    .all()
    .map((i) => i.linearId)
    .filter((id): id is string => id !== null);
  // a synced board has every issue in Linear: the ones it lacks (made before this was so, or never pushed) go now
  const missing = ctx.db
    .select({ id: issues.id })
    .from(issues)
    .leftJoin(issueLinear, eq(issueLinear.issue, issues.id))
    .where(and(eq(issues.board, board.id), eq(issues.archived, false), isNull(issueLinear.linearId)))
    .all();
  for (const { id } of missing) {
    markPending(ctx.db, id);
    await ctx.jobs.linearPush(board.id, id);
  }
  const total = ids.length;
  const state = { state: 'running' as const, done: 0, total, changed: 0, at: ctx.now(), note: '' };
  setRepair(ctx, board.id, state);
  await progress(0, total);
  const facts = (id: string) => {
    const i = issueOfLinear(ctx.db, board.id, id);
    const rels = ctx.db
      .select()
      .from(relations)
      .where(or(eq(relations.issue, i?.id ?? ''), eq(relations.to, i?.id ?? '')))
      .all();
    const ls = ctx.db
      .select()
      .from(links)
      .where(eq(links.issue, i?.id ?? ''))
      .all();
    return JSON.stringify([
      i?.status,
      i?.assignee,
      i?.linearAssignee,
      i?.parent,
      i?.linearParent,
      i?.project,
      i?.cycle,
      rels,
      ls,
    ]);
  };
  try {
    const me = await meOf(ctx, api, board);
    const BATCH = 50;
    for (let n = 0; n < ids.length; n += BATCH) {
      const batch = ids.slice(n, n + BATCH);
      const remotes = await api.issuesByIds(batch);
      const before = new Map(batch.map((id) => [id, facts(id)]));
      for (const remote of remotes) await take(ctx, fresh(ctx, board.id), remote, me);
      for (const remote of remotes) await takeRelations(ctx, fresh(ctx, board.id), remote);
      state.changed += batch.filter((id) => before.get(id) !== facts(id)).length;
      state.done = Math.min(total, n + batch.length);
      setRepair(ctx, board.id, state);
      await progress(state.done, total);
    }
  } catch (error) {
    setRepair(ctx, board.id, { ...state, state: 'error', note: linearTrouble(error) });
    throw error;
  }
  setRepair(ctx, board.id, { ...state, state: 'done', at: ctx.now() });
  const after = fresh(ctx, board.id);
  saveSettings(ctx.db, after.id, { ...after.linear, repaired: REPAIR_VERSION });
  return { total, changed: state.changed };
}

// The board's project for Linear's: the one that follows it, else one of its name (it follows it from now), else new.
function projectFor(ctx: Ctx, board: BoardRow, remote: { id: string; name: string } | null): string {
  if (!remote) return '';
  const all = ctx.db.select().from(projects).where(eq(projects.board, board.id)).all();
  const found =
    all.find((p) => p.linear === remote.id) ??
    all.find((p) => !p.linear && p.name.toLowerCase() === remote.name.toLowerCase());
  if (found) {
    if (!found.linear) ctx.db.update(projects).set({ linear: remote.id }).where(eq(projects.id, found.id)).run();
    return found.id;
  }
  const id = newId();
  ctx.db
    .insert(projects)
    .values({ id, board: board.id, name: remote.name.slice(0, 80), linear: remote.id })
    .run();
  return id;
}

// Whether it was taken: false for a version the pull's overlap brought back (a re-sync takes it again on purpose).
async function take(
  ctx: Ctx,
  board: BoardRow,
  remote: LinearIssue,
  me: LinearPerson,
  fromPull = false,
): Promise<boolean> {
  const local = issueOfLinear(ctx.db, board.id, remote.id);
  if (local?.linearSeen) {
    const theirs = Date.parse(remote.updatedAt);
    // a re-sync's batch was read a while ago: a version older than one already seen is stale, never taken
    if (fromPull ? theirs <= local.linearSeen : theirs < local.linearSeen) return false;
  }
  const scale: readonly number[] = ESTIMATES[board.estimates];
  const fields = {
    title: remote.title || '(untitled)',
    body: remote.description,
    priority: remote.priority,
    labels: remote.labels.filter((l) => l.toLowerCase() !== board.linear.label.toLowerCase()),
    estimate: remote.estimate !== null && scale.includes(remote.estimate) ? remote.estimate : null,
    due: remote.dueDate ?? '',
    project: projectFor(ctx, board, remote.project),
  };
  const status = statusFor(ctx, board, { id: remote.stateId, type: remote.stateType });
  const who = { kind: 'person' as const, email: board.owner, admin: false };
  let issue: IssueRow;
  if (!local) {
    if (remote.archived) return true;
    issue = await createIssue(
      ctx,
      who,
      board,
      { ...fields, status },
      { creator: { kind: 'person', email: board.owner }, linearId: remote.id },
    );
    log(ctx, issue.id, 'synced', 'linear', '', remote.identifier, 'made from Linear');
  } else {
    issue = local;
    const theirs = Date.parse(remote.updatedAt);
    const ours = local.updated;
    const both = local.linearSync.state === 'pending' && local.linearSeen > 0 && theirs > local.linearSeen;
    if (both && ours > theirs) {
      log(
        ctx,
        issue.id,
        'conflict',
        'linear',
        '',
        '',
        'Linear and Docket both changed it; Docket’s change is newer and goes to Linear',
      );
    } else {
      if (both)
        log(
          ctx,
          issue.id,
          'conflict',
          'linear',
          '',
          '',
          'Linear and Docket both changed it; Linear’s change is newer and was kept',
        );
      issue = await applyEdit(ctx, who, issue, board, fields, 'linear', true);
      if (issue.status !== status && status) issue = await takeMove(ctx, board, issue, remote, me, status);
    }
    // an archive in Linear holds whichever side's fields won
    if (remote.archived && !issue.archived) {
      ctx.db.update(issues).set({ archived: true }).where(eq(issues.id, issue.id)).run();
      log(ctx, issue.id, 'archived', 'linear');
      await archived(ctx, issue, who);
      issue = { ...issue, archived: true };
    }
  }
  const pending = issue.linearSync.state === 'pending';
  saveIssue(ctx.db, issue.id, {
    linearKey: remote.identifier,
    linearUrl: remote.url,
    linearSeen: Date.parse(remote.updatedAt),
    cycle: remote.cycle,
    milestone: remote.milestone,
  });
  if (!pending) {
    pulled(ctx.db, issue.id);
    await takeAssignee(ctx, board, issueById(ctx.db, issue.id) ?? issue, remote, me);
  }
  takeLinks(ctx, issue, remote);
  takeHistory(ctx, issue, remote);
  for (const email of remote.subscribers) {
    const who = memberOf(ctx, board, me, '', email);
    if (who) subscribe(ctx, issue.id, who);
  }
  if (board.linear.comments) await takeComments(ctx, board, issue, remote, me);
  return true;
}

// Linear's state becomes the issue's status only when it is news: a change no newer than the state Docket last pushed
// (linear_pushes) is Docket's own echo or older than it, and a change no newer than a Docket edit still waiting to go
// is overruled by it. Docket's own push in flight echoes as the key's user, so that is never taken either. A move
// taken never stops a run (its card asks Stop or Keep). A state no person set (an integration, an automation) never
// moves an issue a run works on: Docket's status goes back.
async function takeMove(
  ctx: Ctx,
  board: BoardRow,
  issue: IssueRow,
  remote: LinearIssue,
  me: LinearPerson,
  status: string,
): Promise<IssueRow> {
  const change = remote.stateChange;
  const at = Date.parse(change?.at ?? remote.updatedAt);
  if (isOurs(ctx.db, issue.id, 'state', at)) return issue;
  const waiting = issue.linearSync.state === 'pending';
  if (waiting && (at <= issue.updated || change?.person?.id === me.id)) return issue;
  const email = change?.person ? memberOf(ctx, board, me, change.person.id, change.person.email) : undefined;
  if (!change?.person && isRunning(runOf(ctx, issue))) {
    const theirs = statusById(ctx, board.id, status)?.name ?? 'another status';
    const ours = statusById(ctx, board.id, issue.status)?.name ?? '';
    log(ctx, issue.id, 'conflict', 'linear', theirs, ours, 'Linear moved it on its own while its run works; it stays');
    await pushLinear(ctx, board, issue);
    return issueById(ctx.db, issue.id) ?? issue;
  }
  const who: PersonWho = { kind: 'person', email: email ?? board.owner, admin: false };
  return applyMove(ctx, who, issue, board, status, undefined, 'linear', 'linear');
}

// The assignee follows Linear's: a member (the key's user is its owner), else Linear's own person, shown read-only.
// An agent of the person Linear names keeps it: it works for them.
async function takeAssignee(
  ctx: Ctx,
  board: BoardRow,
  issue: IssueRow,
  remote: LinearIssue,
  me: LinearPerson,
): Promise<void> {
  if (isOurs(ctx.db, issue.id, 'assignee', Date.parse(remote.updatedAt))) return; // what Docket pushed, or older
  const a = remote.assignee;
  const email = a ? memberOf(ctx, board, me, a.id, a.email) : undefined;
  const external = a && !email ? a : null;
  const now: Assignee | null = email ? { kind: 'person', email } : null;
  const kept = issue.assignee?.kind === 'agent' && email !== undefined && ownerOf(ctx, issue.assignee.agent) === email;
  const assignee = kept ? issue.assignee : now;
  const was = JSON.stringify(issue.assignee);
  if (JSON.stringify(assignee) !== was || JSON.stringify(external) !== JSON.stringify(issue.linearAssignee)) {
    saveIssue(ctx.db, issue.id, { assignee, linearAssignee: external });
  }
  if (JSON.stringify(assignee) === was) return;
  log(
    ctx,
    issue.id,
    'edited',
    'linear',
    issue.assignee ? actorName(ctx, issue.assignee) : '',
    a?.name ?? '',
    'assignee',
  );
  if (email) subscribe(ctx, issue.id, email);
  // a run or a pending start reacts to it; otherwise a mirrored issue's new assignee is no news to send
  if (isRunning(runOf(ctx, issue)) || issue.start) {
    const after = issueById(ctx.db, issue.id);
    const by: PersonWho = { kind: 'person', email: keyOwner(board), admin: false };
    if (after) await assigned(ctx, issue, after, board, by, 'linear');
  }
}

// Linear's attachments are the issue's links (a GitHub one its PR); one Linear dropped goes here too.
function takeLinks(ctx: Ctx, issue: IssueRow, remote: LinearIssue): void {
  const rows = ctx.db.select().from(links).where(eq(links.issue, issue.id)).all();
  for (const a of remote.attachments) {
    const known = rows.find((l) => l.linearId === a.id) ?? rows.find((l) => !l.linearId && l.url === a.url);
    if (known) {
      if (known.title !== a.title || JSON.stringify(known.pr) !== JSON.stringify(a.pr) || !known.linearId) {
        ctx.db.update(links).set({ title: a.title, pr: a.pr, linearId: a.id }).where(eq(links.id, known.id)).run();
      }
      continue;
    }
    ctx.db
      .insert(links)
      .values({
        id: newId(),
        issue: issue.id,
        url: a.url,
        title: a.title,
        pr: a.pr,
        by: 'linear',
        at: ctx.now(),
        linearId: a.id,
      })
      .run();
  }
  const ids = new Set(remote.attachments.map((a) => a.id));
  for (const l of rows) {
    if (l.linearId && !l.gone && !ids.has(l.linearId)) ctx.db.delete(links).where(eq(links.id, l.id)).run();
  }
}

// Linear's history of the issue, each entry once, at the time it happened there.
function takeHistory(ctx: Ctx, issue: IssueRow, remote: LinearIssue): void {
  for (const h of remote.history) {
    const known = ctx.db.select({ id: history.id }).from(history).where(eq(history.linearId, h.id)).get();
    if (known) continue;
    ctx.db
      .insert(history)
      .values({
        issue: issue.id,
        at: Date.parse(h.at) || ctx.now(),
        kind: h.kind,
        by: h.by ? `linear:${h.by}` : 'linear',
        from: h.from.slice(0, 200),
        to: h.to.slice(0, 200),
        detail: h.detail.slice(0, 2000),
        linearId: h.id,
      })
      .run();
  }
}

// Linear's relations and parent, once every issue of the pull is on the board: an end only Linear has stays a
// read-only reference; one gone from Linear goes here.
export async function takeRelations(ctx: Ctx, board: BoardRow, remote: LinearIssue): Promise<void> {
  const issue = issueOfLinear(ctx.db, board.id, remote.id);
  if (!issue) return;
  const parent = remote.parent ? issueOfLinear(ctx.db, board.id, remote.parent.id) : undefined;
  const parentId = parent?.id ?? '';
  const linearParent = parent ? null : remote.parent;
  if (parentId !== issue.parent || JSON.stringify(linearParent) !== JSON.stringify(issue.linearParent)) {
    saveIssue(ctx.db, issue.id, { parent: parentId, linearParent });
  }
  const rows = ctx.db
    .select()
    .from(relations)
    .where(or(eq(relations.issue, issue.id), eq(relations.to, issue.id)))
    .all();
  const seen = new Set<string>();
  for (const r of remote.relations) {
    const type = r.type === 'blocks' || r.type === 'duplicate' ? r.type : 'related';
    const from = issueOfLinear(ctx.db, board.id, r.from.id)?.id ?? '';
    const to = issueOfLinear(ctx.db, board.id, r.to.id)?.id ?? '';
    const ref = !from ? r.from : !to ? r.to : null;
    seen.add(r.id);
    const known =
      rows.find((x) => x.linearId === r.id) ??
      rows.find((x) => !x.linearId && x.issue === from && x.to === to && x.type === type);
    if (known) {
      if (!known.gone)
        ctx.db
          .update(relations)
          .set({ issue: from, to, ref, type, linearId: r.id })
          .where(eq(relations.id, known.id))
          .run();
      continue;
    }
    ctx.db.insert(relations).values({ id: newId(), issue: from, type, to, ref, linearId: r.id }).run();
  }
  for (const x of rows) {
    if (!x.linearId || x.gone || seen.has(x.linearId)) continue;
    ctx.db.delete(relations).where(eq(relations.id, x.id)).run();
    if (x.type === 'blocks' && x.to) await unblocked(ctx, x.to);
  }
  if (rows.some((x) => x.type === 'blocks' && x.to === issue.id)) await unblocked(ctx, issue.id);
}

const EMOJI: Record<string, string> = {
  '+1': '👍',
  thumbsup: '👍',
  '-1': '👎',
  thumbsdown: '👎',
  heart: '❤️',
  tada: '🎉',
  smile: '😄',
  confused: '😕',
  eyes: '👀',
  rocket: '🚀',
};

// Someone in Linear as Docket knows them: a member or person by email, else Linear's own person.
type AuthorOf = (
  name: string,
  email: string,
) => { kind: 'person'; email: string } | { kind: 'linear'; id: string; name: string };

async function takeComments(
  ctx: Ctx,
  board: BoardRow,
  issue: IssueRow,
  remote: LinearIssue,
  me: LinearPerson,
): Promise<void> {
  const authorOf: AuthorOf = (name, email) => {
    const member = memberOf(ctx, board, me, '', email);
    const someone = member ?? (email ? ctx.people.person(email)?.email : undefined);
    return someone ? { kind: 'person' as const, email: someone } : { kind: 'linear' as const, id: email || name, name };
  };
  const replied = new Set<string>(); // threads a reply from Linear just opened again here
  for (const c of [...remote.comments].sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
    let row = ctx.db.select().from(comments).where(eq(comments.linearId, c.id)).get();
    if (row?.author.kind === 'linear' && !row.linearPending && row.body !== c.body.trim() && c.body.trim()) {
      ctx.db.update(comments).set({ body: c.body.trim(), edited: ctx.now() }).where(eq(comments.id, row.id)).run();
    }
    if (!row && c.body.trim()) {
      const parent = c.parentId
        ? ctx.db.select().from(comments).where(eq(comments.linearId, c.parentId)).get()
        : undefined;
      const created = Date.parse(c.createdAt) || ctx.now();
      row = insertComment(
        ctx,
        issue,
        authorOf(c.userName, c.userEmail),
        c.body,
        parent?.issue === issue.id ? parent.id : '',
        {
          created,
          linearId: c.id,
        },
      );
      if (row.parent) replied.add(row.parent);
      if (ctx.now() - created < FRESH_MS) await tellFollowers(ctx, issue, board, row, new Set());
    }
    if (row) takeReactions(ctx, row.id, c.reactions, authorOf);
  }
  for (const c of remote.comments) {
    const row = c.parentId ? undefined : ctx.db.select().from(comments).where(eq(comments.linearId, c.id)).get();
    if (row) takeResolved(ctx, row, c, replied.has(row.id), authorOf);
  }
}

// A thread resolved or opened again in Linear follows here; one changed only here waits for its push.
function takeResolved(ctx: Ctx, row: CommentRow, c: LinearCommentRow, replied: boolean, authorOf: AuthorOf): void {
  const there = c.resolvedAt !== '';
  if (there === row.linearResolved && !replied) return;
  const a = authorOf(c.resolvedByName, c.resolvedByEmail);
  // someone only Linear has is shown by name
  const by = a.kind === 'person' ? authorKey(a) : a.id ? `linear:${a.name || a.id}` : 'linear';
  ctx.db
    .update(comments)
    .set(
      there
        ? { resolved: Date.parse(c.resolvedAt) || ctx.now(), resolvedBy: by, linearResolved: true }
        : { resolved: 0, resolvedBy: '', linearResolved: false },
    )
    .where(eq(comments.id, row.id))
    .run();
}

// Linear's reactions on a comment, the emoji Docket has; ones taken off in Linear go here too.
function takeReactions(
  ctx: Ctx,
  comment: string,
  remote: { emoji: string; name: string; email: string }[],
  authorOf: AuthorOf,
): void {
  const want = new Map<string, { emoji: string; who: string; name: string }>();
  for (const r of remote) {
    const emoji = EMOJI[r.emoji];
    if (!emoji) continue;
    const a = authorOf(r.name, r.email);
    const who = a.kind === 'person' ? `person:${a.email}` : `linear:${a.id}`;
    want.set(`${emoji} ${who}`, { emoji, who, name: a.kind === 'person' ? a.email : a.name });
  }
  const have = ctx.db.select().from(reactions).where(eq(reactions.comment, comment)).all();
  for (const [key, r] of want) {
    if (!have.some((h) => `${h.emoji} ${h.who}` === key))
      ctx.db
        .insert(reactions)
        .values({ comment, ...r })
        .run();
  }
  for (const h of have) {
    if (h.who.startsWith('linear:') && !want.has(`${h.emoji} ${h.who}`)) {
      ctx.db
        .delete(reactions)
        .where(and(eq(reactions.comment, comment), eq(reactions.emoji, h.emoji), eq(reactions.who, h.who)))
        .run();
    }
  }
}
