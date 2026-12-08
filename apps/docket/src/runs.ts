// The card pipeline as the service sees it. The run itself lives in the assignee agent (its machine, its chats); here
// are when one starts (an issue assigned to an agent comes into a Ready status on a board with the pipeline on), what
// each report moves (the issue follows its stage), what its agent's owner answers (a merge's yes after a 6 s Undo), and
// when one stops (moved out, taken off the agent, archived).
import {
  actorKey,
  canHalt,
  canMove,
  isClosedType,
  RESUME_WORDS,
  ROLE_OF_STAGE,
  RUNNING,
  stuckQueued,
  UNDO_MS,
  type Ask,
  type MoveCause,
  type Resumable,
  type Stage,
  type StatusRole,
} from '@agentlab/core/docket-model';
import type { toAgent, toDocket } from '@agentlab/core/docket-link';
import { and, desc, eq, gte, inArray } from 'drizzle-orm';
import type { z } from 'zod';
import { ownerOf, whoKey, type BoardRow, type IssueRow, type PersonWho, type Who } from './access.ts';
import {
  projectsOf,
  roleStatus,
  statusById,
  statusesOf,
  statusLookup,
  type StatusOf,
} from './features/boards/index.ts';
import { DocketError, hubLink, type Ctx } from './ctx.ts';
import { boardById, issueById, issuesWhere, newId, saveIssue } from './db/rows.ts';
import {
  boards,
  comments,
  history,
  issueLinear,
  issues,
  links,
  relations,
  runs,
  type PendingStart,
  type RunHalt,
} from './db/schema.ts';
import { log, nameOf } from './history.ts';
import { addNotice, identifier, tellClosed } from './inbox.ts';
import { markPending } from './db/linear.ts';
import { positionBefore } from './positions.ts';

export type RunRow = typeof runs.$inferSelect;
// a report as `report` takes it: its `at` already in Docket's epoch ms (the link handler converts the agent's seconds)
type Report = z.output<(typeof toDocket)['report']['input']>;
type Brief = z.input<(typeof toAgent)['startRun']['input']>['issue'];

export function isRunning(run: RunRow | undefined): run is RunRow {
  return run !== undefined && RUNNING.includes(run.stage);
}

export function runOf(ctx: Ctx, issue: IssueRow): RunRow | undefined {
  return issue.run ? ctx.db.select().from(runs).where(eq(runs.id, issue.run)).get() : undefined;
}

// runOf for many issues at once, by issue id.
export function runsOf(ctx: Ctx, list: IssueRow[]): Map<string, RunRow> {
  const ids = list.map((i) => i.run).filter(Boolean);
  const byId = new Map(
    ctx.db
      .select()
      .from(runs)
      .where(inArray(runs.id, ids))
      .all()
      .map((r) => [r.id, r]),
  );
  const out = new Map<string, RunRow>();
  for (const i of list) {
    const run = i.run ? byId.get(i.run) : undefined;
    if (run) out.set(i.id, run);
  }
  return out;
}

export function brief(ctx: Ctx, issue: IssueRow, board: BoardRow): Brief {
  return {
    id: issue.id,
    identifier: identifier(board, issue),
    title: issue.title,
    body: issue.body,
    url: hubLink(ctx, `/docket/${identifier(board, issue)}`),
    board: { id: board.id, key: board.key, name: board.name },
    labels: issue.labels,
    priority: issue.priority,
  };
}

function fresh(ctx: Ctx, id: string): IssueRow {
  const row = issueById(ctx.db, id);
  if (!row) throw new DocketError('No such issue.', 404);
  return row;
}

// The issue's status follows its run's stage (blocked, stopped and failed leave it where it is).
async function follow(ctx: Ctx, issue: IssueRow, board: BoardRow, stage: Stage, by: string): Promise<void> {
  const role: StatusRole | undefined = ROLE_OF_STAGE[stage];
  if (!role) return;
  const to = roleStatus(ctx, board.id, role);
  if (issue.status === to.id) return;
  const from = statusById(ctx, board.id, issue.status);
  const now = ctx.now();
  ctx.db
    .update(issues)
    .set({
      status: to.id,
      entered: now,
      updated: now,
      position: positionBefore(ctx, board.id, to.id, undefined, issue.id),
    })
    .where(eq(issues.id, issue.id))
    .run();
  log(ctx, issue.id, 'moved', by, from?.name ?? '', to.name, '', { cause: 'run' });
  await tellClosed(ctx, fresh(ctx, issue.id), board, from, to, by);
  await pushLinear(ctx, board, issue); // else Linear keeps the old state, and its next pull moves the card back
}

// A synced board's issue changed here: it goes to Linear as its own job.
export async function pushLinear(ctx: Ctx, board: BoardRow, issue: IssueRow): Promise<void> {
  if (!board.linear.on || !board.linear.team) return;
  markPending(ctx.db, issue.id);
  await ctx.jobs.linearPush(board.id, issue.id);
}

function repoOf(ctx: Ctx, issue: IssueRow, board: BoardRow): string {
  const project = projectsOf(ctx, board.id).find((p) => p.id === issue.project);
  return project?.repo || board.pipeline.repo;
}

// What may tell the agent the repository when none is set: the issue's latest comments and its links.
function hintsOf(ctx: Ctx, issueId: string): { comments: string[]; links: string[] } {
  const said = ctx.db
    .select({ body: comments.body })
    .from(comments)
    .where(and(eq(comments.issue, issueId), eq(comments.deleted, false)))
    .orderBy(desc(comments.created))
    .limit(50)
    .all();
  const linked = ctx.db
    .select({ url: links.url })
    .from(links)
    .where(and(eq(links.issue, issueId), eq(links.gone, false)))
    .limit(50)
    .all();
  return { comments: said.map((c) => c.body.slice(0, 4000)), links: linked.map((l) => l.url) };
}

function activeRuns(ctx: Ctx, agent: string, board: string): RunRow[] {
  const ids = new Set(
    ctx.db
      .select({ id: issues.id })
      .from(issues)
      .where(eq(issues.board, board))
      .all()
      .map((i) => i.id),
  );
  return ctx.db
    .select()
    .from(runs)
    .where(and(eq(runs.agent, agent), inArray(runs.stage, [...RUNNING])))
    .all()
    .filter((r) => ids.has(r.issue));
}

function setStart(ctx: Ctx, issue: IssueRow, start: PendingStart | null): void {
  saveIssue(ctx.db, issue.id, { start });
}

const LINEAR_CLOSED = new Set(['completed', 'canceled', 'duplicate']);

// Done, canceled or a duplicate: agents never start it.
export function closed(
  ctx: Ctx,
  issue: Pick<IssueRow, 'board' | 'status'>,
  statusOf: StatusOf = (board, id) => statusById(ctx, board, id),
): boolean {
  return isClosedType(statusOf(issue.board, issue.status)?.type);
}

// The open issues that block this one, by identifier: on the board (not archived or closed), or only in Linear (by
// its state there).
export function waitingOn(ctx: Ctx, issueId: string): string[] {
  return waitingOnAll(ctx, [issueId]).get(issueId) ?? [];
}

// waitingOn for many issues at once, by issue id.
export function waitingOnAll(ctx: Ctx, issueIds: string[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const rows = ctx.db
    .select()
    .from(relations)
    .where(and(inArray(relations.to, issueIds), eq(relations.type, 'blocks'), eq(relations.gone, false)))
    .all();
  const others = new Map(
    ctx.db
      .select({
        id: issues.id,
        board: issues.board,
        status: issues.status,
        number: issues.number,
        linearKey: issueLinear.linearKey,
        archived: issues.archived,
      })
      .from(issues)
      .leftJoin(issueLinear, eq(issueLinear.issue, issues.id))
      .where(inArray(issues.id, rows.map((r) => r.issue).filter(Boolean)))
      .all()
      .map((i) => [i.id, i]),
  );
  const boardIds = [...new Set([...others.values()].map((i) => i.board))];
  const boardRows = new Map(
    ctx.db
      .select({ id: boards.id, key: boards.key })
      .from(boards)
      .where(inArray(boards.id, boardIds))
      .all()
      .map((b) => [b.id, b]),
  );
  const statusOf = statusLookup(ctx, boardIds);
  for (const r of rows) {
    const list = out.get(r.to) ?? [];
    out.set(r.to, list);
    if (!r.issue) {
      if (r.ref && !LINEAR_CLOSED.has(r.ref.type)) list.push(r.ref.identifier);
      continue;
    }
    const other = others.get(r.issue);
    if (!other || other.archived || closed(ctx, other, statusOf)) continue;
    const board = boardRows.get(other.board);
    if (board) list.push(identifier(board, other));
  }
  return out;
}

// Who readied an issue, from the key its pending start keeps.
function whoOf(ctx: Ctx, key: string): Who {
  if (key.startsWith('agent:')) {
    const [agent = '', companion] = key.slice('agent:'.length).split('/');
    const owner = ownerOf(ctx, agent) ?? '';
    return companion ? { kind: 'agent', agent, owner, companion } : { kind: 'agent', agent, owner };
  }
  return { kind: 'person', email: key.replace(/^person:/, ''), admin: false };
}

// An issue that waited on blockers: once none is open, it goes on as if just readied.
export async function unblocked(ctx: Ctx, issueId: string): Promise<void> {
  const issue = issueById(ctx.db, issueId);
  if (issue?.start?.state !== 'blocked' || waitingOn(ctx, issue.id).length) return;
  const by = issue.start.by;
  setStart(ctx, issue, null);
  log(ctx, issue.id, 'unblocked', 'pipeline');
  await readied(ctx, fresh(ctx, issue.id), boardRow(ctx, issue.board), whoOf(ctx, by));
  await pickUp(ctx, issue.board);
}

// `blocker` closed, was archived or stopped blocking: the issues it blocked may go on.
export async function released(ctx: Ctx, blocker: string): Promise<void> {
  const blocked = ctx.db
    .select({ to: relations.to })
    .from(relations)
    .where(and(eq(relations.issue, blocker), eq(relations.type, 'blocks')))
    .all();
  for (const { to } of blocked) if (to) await unblocked(ctx, to);
  const board = ctx.db.select({ board: issues.board }).from(issues).where(eq(issues.id, blocker)).get()?.board;
  if (blocked.length && board) await pickUp(ctx, board);
}

// Starts the issue's run on its agent now: a run row, the issue in Working, and the call to the agent (a job). resume:
// the agent goes back to the issue's chat and plan, and fails the run when it has none.
export async function startRun(
  ctx: Ctx,
  issue: IssueRow,
  board: BoardRow,
  by: string,
  resume = false,
): Promise<RunRow> {
  if (issue.assignee?.kind !== 'agent') throw new DocketError('Assign it to an agent first.');
  if (isRunning(runOf(ctx, issue))) throw new DocketError('It is already running.');
  if (closed(ctx, issue)) throw new DocketError('It is closed: agents only start open issues.');
  const blockers = waitingOn(ctx, issue.id);
  if (blockers.length) throw new DocketError(`Waiting on ${blockers.join(', ')}: it starts when they close.`);
  const repo = repoOf(ctx, issue, board); // none: the agent picks one of its workspace's
  const agent = issue.assignee.agent;
  const attempt = ctx.db.select({ id: runs.id }).from(runs).where(eq(runs.issue, issue.id)).all().length + 1;
  const now = ctx.now();
  const run: RunRow = {
    id: newId(),
    issue: issue.id,
    agent,
    companion: issue.assignee.companion ?? '',
    attempt,
    stage: 'queued',
    detail: '',
    picked: '',
    pr: null,
    ask: null,
    halt: null,
    wait: null,
    mergeAt: 0,
    resumable: '',
    dismissed: false,
    seq: 0,
    by,
    started: now,
    updated: now,
  };
  ctx.db.insert(runs).values(run).run();
  saveIssue(ctx.db, issue.id, { run: run.id, start: null });
  log(ctx, issue.id, 'stage', by, '', 'queued', resume ? `attempt ${attempt}, resumed` : `attempt ${attempt}`);
  await follow(ctx, issue, board, 'queued', by);
  await callStart(ctx, issue, board, run, repo, resume);
  return run;
}

// The call that has the agent start (or, for a run it has queued, look again at) the issue's run.
async function callStart(
  ctx: Ctx,
  issue: IssueRow,
  board: BoardRow,
  run: RunRow,
  repo: string,
  resume = false,
): Promise<void> {
  if (issue.assignee?.kind !== 'agent') return;
  await ctx.jobs.dispatch({
    call: 'startRun',
    agent: run.agent,
    issue: issue.id,
    input: {
      runId: run.id,
      issue: brief(ctx, issue, board),
      ...(issue.assignee.companion ? { companion: issue.assignee.companion } : {}),
      hints: hintsOf(ctx, issue.id),
      settings: {
        ...(repo ? { repo } : {}),
        plans: board.pipeline.plans,
        merge: board.pipeline.merge,
        rounds: board.pipeline.rounds,
      },
      resume,
      earlier: ctx.db
        .select({ id: runs.id })
        .from(runs)
        .where(eq(runs.issue, issue.id))
        .orderBy(desc(runs.started))
        .limit(201)
        .all()
        .map((r) => r.id)
        .filter((id) => id !== run.id)
        .slice(0, 200),
    },
  });
}

// A queued run that is stuck, started again by its owner: the agent is called again, and puts back its lost step or
// looks at once whether what held it still does; its clock starts over, so it shows waiting until the agent says.
async function restartQueued(ctx: Ctx, issue: IssueRow, board: BoardRow, run: RunRow, by: string): Promise<void> {
  ctx.db.update(runs).set({ wait: null, updated: ctx.now() }).where(eq(runs.id, run.id)).run();
  log(ctx, issue.id, 'stage', by, 'queued', 'queued', 'tried again');
  await callStart(ctx, issue, board, run, repoOf(ctx, issue, board));
}

// A try of the call that starts a run did not reach its agent: its queued run waits for the agent to come back.
export function startMissed(ctx: Ctx, runId: string): void {
  const run = ctx.db.select().from(runs).where(eq(runs.id, runId)).get();
  if (run?.stage !== 'queued' || run.wait?.why === 'agent') return;
  ctx.db
    .update(runs)
    .set({ wait: { why: 'agent', until: 0, ahead: 0 }, updated: ctx.now() })
    .where(eq(runs.id, run.id))
    .run();
}

export function textOf(issue: Pick<IssueRow, 'title' | 'body'>): string {
  return `${issue.title}\n${issue.body}`;
}

// The same text once Linear's markdown rewrites are undone: its bullets (- * +), line ends, trailing spaces, escapes
// and blank-line runs. Only the words count as a change.
export function sameWords(a: string, b: string): boolean {
  const plain = (t: string) =>
    t
      .replace(/\r\n?/g, '\n')
      .replace(/\\([\\`*_{}[\]()#+\-.!>|~])/g, '$1')
      .replace(/^(\s*)[-*+](\s)/gm, '$1-$2')
      .replace(/[ \t]+$/gm, '')
      .replace(/\n{2,}/g, '\n\n')
      .trim();
  return plain(a) === plain(b);
}

// The agent's owner OKs the issue's text before a run when someone else (a colleague, an agent, Linear) wrote it or
// changed it since they did: who, as an ask's `about` ('' who: unknown); undefined when the text is the owner's.
function unapprovedBy(issue: IssueRow, owner: string): PendingStart['about'] {
  if (issue.approved?.by === owner && sameWords(issue.approved.text, textOf(issue))) return undefined;
  const who = issue.approved?.by ? `person:${issue.approved.by}` : issue.linearId ? '' : actorKey(issue.creator);
  return { reason: 'text', who };
}

// An ask's reason in words, with each name as it is now.
export function startWhy(ctx: Ctx, about: NonNullable<PendingStart['about']>): string {
  if (about.reason === 'readied') return `${nameOf(ctx, about.who)} readied it.`;
  if (about.reason === 'board') return 'The board starts runs on your Start.';
  return `${about.who ? nameOf(ctx, about.who) : 'Someone else'} wrote it: it runs on this text, as it is now.`;
}

function approve(ctx: Ctx, issue: IssueRow, owner: string): void {
  ctx.db
    .update(issues)
    .set({ approved: { by: owner, text: textOf(issue) } })
    .where(eq(issues.id, issue.id))
    .run();
}

async function askStart(
  ctx: Ctx,
  issue: IssueRow,
  board: BoardRow,
  owner: string,
  by: string,
  about: NonNullable<PendingStart['about']>,
) {
  const why = startWhy(ctx, about);
  setStart(ctx, issue, { state: 'ask', by, at: ctx.now(), why, about });
  log(ctx, issue.id, 'asked', 'pipeline', '', '', `start: ${why}`);
  await addNotice(ctx, { person: owner, board, issue, kind: 'ask', by: 'pipeline' });
}

// An issue assigned to an agent is in a Ready status: it starts, or waits for a free slot or for its owner's Start.
export async function readied(ctx: Ctx, issue: IssueRow, board: BoardRow, by: Who): Promise<void> {
  if (!board.pipeline.on || issue.assignee?.kind !== 'agent' || isRunning(runOf(ctx, issue))) return;
  const agent = issue.assignee.agent;
  const owner = ownerOf(ctx, agent);
  if (!owner) return;
  const byOwner = (by.kind === 'person' && by.email === owner) || (by.kind === 'agent' && by.agent === agent);
  const now = ctx.now();
  const blockers = waitingOn(ctx, issue.id);
  if (blockers.length) {
    setStart(ctx, issue, { state: 'blocked', by: whoKey(by), at: now, why: `Waiting on ${blockers.join(', ')}` });
    log(ctx, issue.id, 'waiting', 'pipeline', '', blockers.join(', '), 'blocked by open issues');
    return;
  }
  let about: PendingStart['about'];
  if (!byOwner) about = { reason: 'readied', who: whoKey(by) };
  else about = unapprovedBy(issue, owner);
  if (!about && board.pipeline.start === 'ask') about = { reason: 'board', who: '' };
  if (about) {
    await askStart(ctx, issue, board, owner, whoKey(by), about);
    return;
  }
  if (activeRuns(ctx, agent, board.id).length >= board.pipeline.wip) {
    setStart(ctx, issue, {
      state: 'wip',
      by: `agent:${agent}`,
      at: now,
      why: 'It starts when a run of its agent ends.',
    });
    return;
  }
  await startRun(ctx, issue, board, `person:${owner}`);
}

// The board's auto pickup: Ready issues that are unassigned or its agent's owner's go to the default agent, most
// urgent first, then in Ready's order, while the agent has room (wip). Another person's (Linear's too), a blocked, a waiting or a
// closed one is never taken; one taken off the agent or moved out of Ready waits until it comes into Ready again.
export async function pickUp(ctx: Ctx, boardId: string): Promise<void> {
  const board = boardRow(ctx, boardId);
  const agent = board.pipeline.agent ?? '';
  const owner = ownerOf(ctx, agent);
  if (!board.pipeline.on || !board.pipeline.autoPickup || !owner) return;
  const ready = new Set(
    statusesOf(ctx, board.id)
      .filter((s) => s.role === 'ready')
      .map((s) => s.id),
  );
  const live = issuesWhere(ctx.db, and(eq(issues.board, board.id), eq(issues.archived, false)));
  const mine = (i: IssueRow) => i.assignee?.kind === 'agent' && i.assignee.agent === agent;
  let busy = activeRuns(ctx, agent, board.id).length + live.filter((i) => mine(i) && i.start).length;
  const takenSince = (i: IssueRow) =>
    ctx.db
      .select({ id: history.id })
      .from(history)
      .where(and(eq(history.issue, i.id), eq(history.kind, 'picked'), gte(history.at, i.entered)))
      .get() !== undefined;
  const free = live
    .filter(
      (i) =>
        ready.has(i.status) &&
        !i.start &&
        !i.linearAssignee &&
        (i.assignee === null || (i.assignee.kind === 'person' && i.assignee.email === owner)) &&
        !closed(ctx, i) &&
        !isRunning(runOf(ctx, i)) &&
        !waitingOn(ctx, i.id).length &&
        !takenSince(i),
    )
    .sort((a, b) => (a.priority || 5) - (b.priority || 5) || a.position - b.position);
  const by: Who = { kind: 'agent', agent, owner };
  for (const issue of free) {
    if (busy >= board.pipeline.wip) return;
    busy++;
    saveIssue(ctx.db, issue.id, { assignee: { kind: 'agent', agent }, updated: ctx.now() });
    log(ctx, issue.id, 'picked', `agent:${agent}`, '', agent, `Picked up by ${agent} from Ready`);
    if (issue.linearId) await pushLinear(ctx, board, issue);
    await assigned(ctx, issue, fresh(ctx, issue.id), board, by);
  }
}

// A run of `agent` on `board` ended: the next issue waiting for a slot starts (urgent first, then by its place).
// The agent's issues on the board that wait for a free slot (wip), in the order they start: most urgent first.
function inLine(ctx: Ctx, agent: string, board: string): IssueRow[] {
  return issuesWhere(
    ctx.db,
    and(
      eq(issues.assigneeAgent, agent),
      eq(issues.board, board),
      eq(issues.archived, false),
      eq(issues.startState, 'wip'),
    ),
  ).sort((a, b) => (a.priority || 5) - (b.priority || 5) || a.position - b.position);
}

// How many of its agent's issues start before this one, which waits for a free slot.
export function slotsAhead(ctx: Ctx, issue: IssueRow): number {
  if (issue.assignee?.kind !== 'agent') return 0;
  const line = inLine(ctx, issue.assignee.agent, issue.board);
  return Math.max(
    0,
    line.findIndex((i) => i.id === issue.id),
  );
}

export async function nextWaiting(ctx: Ctx, agent: string, board: BoardRow): Promise<void> {
  if (activeRuns(ctx, agent, board.id).length >= board.pipeline.wip) return;
  const waiting = inLine(ctx, agent, board.id);
  const owner = ownerOf(ctx, agent) ?? '';
  for (const next of waiting) {
    const blockers = waitingOn(ctx, next.id);
    if (blockers.length) {
      setStart(ctx, next, {
        ...(next.start ?? { by: 'pipeline', at: ctx.now() }),
        state: 'blocked',
        why: `Waiting on ${blockers.join(', ')}`,
      });
      continue;
    }
    // its text changed while it waited (someone else's edit): its owner OKs it first
    const about = unapprovedBy(next, owner);
    if (about) {
      await askStart(ctx, next, board, owner, next.start?.by ?? 'pipeline', about);
      continue;
    }
    await startRun(ctx, next, board, next.start?.by ?? 'pipeline');
    return;
  }
}

export function boardRow(ctx: Ctx, id: string): BoardRow {
  const board = boardById(ctx.db, id);
  if (!board) throw new DocketError('No such board.', 404);
  return board;
}

// A stopping, stopped or failed run's chats after a report: they move only along HALTS, and a report older than the
// halt kept (reports are jobs, so they may come out of order) leaves it as it is.
function haltAfter(run: RunRow, input: Report): RunHalt | null {
  if (input.stage !== 'stopping' && input.stage !== 'stopped' && input.stage !== 'failed') return null;
  const goesOn = run.stage === input.stage || (run.stage === 'stopping' && input.stage === 'stopped');
  const kept = goesOn ? run.halt : null;
  if (input.stage === 'stopped' && input.halt?.state !== 'halted' && run.stage !== 'stopped') {
    throw new DocketError('A run is stopped only once its chats were seen settled.', 409);
  }
  if (!input.halt) return kept;
  if (kept && kept.at > input.atMs) return kept;
  if (!canHalt(kept?.state ?? null, input.halt.state)) {
    throw new DocketError(`A run's chats can’t go from ${kept?.state ?? 'none'} to ${input.halt.state}.`, 409);
  }
  return { state: input.halt.state, why: input.halt.why, at: input.atMs };
}

// A report from the agent that runs it: the stage moves (only along the stages), and the issue follows.
export async function report(ctx: Ctx, agent: string, input: Report): Promise<void> {
  const run = ctx.db.select().from(runs).where(eq(runs.id, input.runId)).get();
  if (!run || run.agent !== agent) throw new DocketError(`No run ${input.runId} of ${agent}.`, 404);
  // the agent's outbox numbers its reports: one it sent again, or one a newer report overtook, changes nothing
  if (input.seq !== undefined && input.seq <= run.seq) return;
  const seq = input.seq ?? run.seq;
  // its stop still going, said before the report that saw it settled (reports are jobs: they may come out of order);
  // and a running stage said before the agent saw the stop Docket made here
  const late =
    (run.stage === 'stopped' && input.stage === 'stopping') ||
    (run.stage === 'stopping' && RUNNING.includes(input.stage));
  if (late) {
    ctx.db.update(runs).set({ seq }).where(eq(runs.id, run.id)).run();
    return;
  }
  if (input.stage !== run.stage && !canMove(run.stage, input.stage)) {
    throw new DocketError(`A run can’t go from ${run.stage} to ${input.stage}.`, 409);
  }
  const issue = fresh(ctx, run.issue);
  const board = boardRow(ctx, issue.board);
  const over = !RUNNING.includes(input.stage);
  const ask = over ? null : input.ask ? { kind: input.ask.kind, text: input.ask.text, at: ctx.now() } : null;
  const halt = haltAfter(run, input);
  // on a running stage, a report that only sets or clears the wait leaves the rest (its detail, its ask) as it is
  const waitOnly = input.wait !== undefined && input.stage === run.stage && input.stage !== 'queued' && !over;
  // a running stage keeps the wait its chat's usage limit set until it is cleared or the stage moves on
  const keeps = input.stage !== 'queued' && input.stage === run.stage && !over;
  const wait = keeps && input.wait === undefined ? run.wait : (input.wait ?? null);
  ctx.db
    .update(runs)
    .set({
      stage: input.stage,
      detail: waitOnly ? run.detail : input.detail,
      ...(input.pr ? { pr: input.pr } : {}),
      ...(input.picked !== undefined ? { picked: input.picked } : {}),
      ask: waitOnly ? run.ask : ask,
      halt: waitOnly ? run.halt : halt,
      ...(input.resumable !== undefined ? { resumable: input.resumable } : {}),
      wait,
      ...(input.stage === 'merge_ok' ? {} : { mergeAt: 0 }),
      seq,
      updated: ctx.now(),
    })
    .where(eq(runs.id, run.id))
    .run();
  const by = `agent:${agent}`;
  if (input.stage !== run.stage) log(ctx, issue.id, 'stage', by, run.stage, input.stage, input.detail);
  // detail: what the agent saw in T3 (its refusal raw, which the hub words plainly)
  if (halt && halt.state !== run.halt?.state)
    log(ctx, issue.id, 'halt', by, run.halt?.state ?? '', halt.state, halt.why);
  if (issue.run === run.id) await follow(ctx, issue, board, input.stage, by);
  if (input.stage === 'merged') await released(ctx, issue.id);
  const owner = ownerOf(ctx, agent);
  if (ask && owner && (run.ask?.kind !== ask.kind || run.ask.text !== ask.text)) {
    log(ctx, issue.id, 'asked', by, '', '', `${ask.kind}: ${ask.text.slice(0, 300)}`);
    await addNotice(ctx, { person: owner, board, issue, kind: 'ask', by: { kind: 'agent', agent } });
  }
  if (over) await nextWaiting(ctx, agent, board);
  if (over) await pickUp(ctx, board.id);
}

function mustOwn(ctx: Ctx, who: PersonWho, agent: string): void {
  if (ownerOf(ctx, agent) !== who.email) {
    throw new DocketError(`Only ${ownerOf(ctx, agent) ?? 'its owner'} decides for ${agent}.`, 403);
  }
}

// The agent owner's Start: now, whatever the board's start setting says.
export async function start(ctx: Ctx, who: PersonWho, issue: IssueRow, board: BoardRow): Promise<string> {
  if (issue.assignee?.kind !== 'agent') throw new DocketError('Assign it to an agent first.');
  mustOwn(ctx, who, issue.assignee.agent);
  if (!board.pipeline.on) throw new DocketError('The pipeline is off on this board.');
  const run = runOf(ctx, issue);
  if (run && stuckQueued(run, ctx.now())) {
    await restartQueued(ctx, issue, board, run, `person:${who.email}`);
    return 'Tried again: its agent looks at it now.';
  }
  await startRun(ctx, issue, board, `person:${who.email}`);
  approve(ctx, issue, who.email);
  return 'Started: it plans first.';
}

// What the issue's run can be taken back to: it failed or stopped, its agent keeps a chat holding the plan, and its
// owner has not dismissed it ('' : nothing, or not now).
export function resumeOf(run: RunRow | undefined): Resumable {
  if (!run || run.dismissed || (run.stage !== 'failed' && run.stage !== 'stopped')) return '';
  return run.resumable;
}

// The agent owner's Resume: a new run that goes back to the chat and plan the issue's last run left, where Start
// begins as if there were none.
export async function resume(ctx: Ctx, who: PersonWho, issue: IssueRow, board: BoardRow): Promise<string> {
  const run = runOf(ctx, issue);
  const to = resumeOf(run);
  if (!run || !to) throw new DocketError('Nothing to resume here: Start it instead.');
  mustOwn(ctx, who, run.agent);
  if (!board.pipeline.on) throw new DocketError('The pipeline is off on this board.');
  await startRun(ctx, issue, board, `person:${who.email}`, true);
  approve(ctx, issue, who.email);
  return `Resumed: ${RESUME_WORDS[to]}, in the chat that holds its plan.`;
}

// The agent owner leaves a failed or stopped run as it is: Needs you stops listing it, and Resume goes.
export function dismissResume(ctx: Ctx, who: PersonWho, issue: IssueRow): string {
  const run = runOf(ctx, issue);
  if (!run || !resumeOf(run)) throw new DocketError('Nothing to dismiss here.');
  mustOwn(ctx, who, run.agent);
  ctx.db.update(runs).set({ dismissed: true, updated: ctx.now() }).where(eq(runs.id, run.id)).run();
  log(ctx, issue.id, 'decided', `person:${who.email}`, '', '', 'resume: dismissed');
  return 'Dismissed: it stays as it is.';
}

// The issues of these agents whose run can be resumed, for their owner's Needs you.
export function resumesOf(ctx: Ctx, agents: string[]) {
  const out: {
    issue: string;
    board: string;
    title: string;
    stage: 'failed' | 'stopped';
    kind: Exclude<Resumable, ''>;
    agent: string;
    at: number;
  }[] = [];
  const over = ctx.db
    .select()
    .from(runs)
    .where(and(inArray(runs.agent, agents), inArray(runs.stage, ['failed', 'stopped'])))
    .orderBy(desc(runs.updated))
    .all();
  for (const run of over) {
    const kind = resumeOf(run);
    const issue = ctx.db.select().from(issues).where(eq(issues.id, run.issue)).get();
    if (!kind || !issue || issue.run !== run.id || issue.archived || closed(ctx, issue)) continue;
    const board = ctx.db.select().from(boards).where(eq(boards.id, issue.board)).get();
    if (board) {
      const stage = run.stage as 'failed' | 'stopped';
      const about = { issue: identifier(board, issue), board: board.key, title: issue.title };
      out.push({ ...about, stage, kind, agent: run.agent, at: run.updated });
    }
  }
  return out;
}

// The run is stopping here at once (it goes no further) and the agent is told (a job, retried while its link is down);
// its chats show requesting until the agent reports what T3 did with the stop, and it is stopped only once the agent
// saw T3 settle them.
export async function stopRun(ctx: Ctx, issue: IssueRow, by: string, why: string): Promise<boolean> {
  const run = runOf(ctx, issue);
  if (!isRunning(run) || !canMove(run.stage, 'stopping')) return false;
  const halt: RunHalt = { state: 'requesting', why: '', at: ctx.now() };
  ctx.db
    .update(runs)
    .set({ stage: 'stopping', ask: null, halt, mergeAt: 0, updated: ctx.now() })
    .where(eq(runs.id, run.id))
    .run();
  await ctx.jobs.undoMerge(run.id);
  log(ctx, issue.id, 'stage', by, run.stage, 'stopping', why);
  await ctx.jobs.dispatch({ call: 'stopRun', agent: run.agent, issue: issue.id, input: { runId: run.id, by } });
  await nextWaiting(ctx, run.agent, boardRow(ctx, issue.board));
  await pickUp(ctx, issue.board);
  return true;
}

export async function stop(ctx: Ctx, who: PersonWho, issue: IssueRow): Promise<string> {
  const run = runOf(ctx, issue);
  if (!isRunning(run)) throw new DocketError('It is not running.');
  mustOwn(ctx, who, run.agent);
  await stopRun(ctx, issue, `person:${who.email}`, 'stopped by its owner');
  return 'Stopping its T3 chat. Its worktree is kept.';
}

async function sendDecide(ctx: Ctx, run: RunRow, ask: Ask, yes: boolean, by: string, text = ''): Promise<void> {
  ctx.db.update(runs).set({ ask: null, updated: ctx.now() }).where(eq(runs.id, run.id)).run();
  await ctx.jobs.dispatch({
    call: 'decide',
    agent: run.agent,
    issue: run.issue,
    input: { runId: run.id, ask, yes, by, ...(text ? { text } : {}) },
  });
}

// The agent owner's answer to what the issue waits on: a start, or its run's ask.
export async function decide(
  ctx: Ctx,
  who: PersonWho,
  issue: IssueRow,
  board: BoardRow,
  yes: boolean,
  text: string,
): Promise<string> {
  const words = text.trim().replace(/\s+/g, ' ');
  const by = `person:${who.email}`;
  if (issue.start?.state === 'ask' && issue.assignee?.kind === 'agent') {
    mustOwn(ctx, who, issue.assignee.agent);
    log(ctx, issue.id, 'decided', by, '', '', `start: ${yes ? 'yes' : 'no'}`);
    if (yes) {
      await startRun(ctx, issue, board, by);
      approve(ctx, issue, who.email);
      return 'Started: it plans first.';
    }
    setStart(ctx, issue, null);
    const backlog = roleStatus(ctx, board.id, 'backlog');
    const now = ctx.now();
    ctx.db.update(issues).set({ status: backlog.id, entered: now, updated: now }).where(eq(issues.id, issue.id)).run();
    log(ctx, issue.id, 'moved', by, '', backlog.name, 'not started', { cause: 'run' });
    await pushLinear(ctx, board, issue); // else Linear keeps Ready
    return `Moved to ${backlog.name}.`;
  }
  const run = runOf(ctx, issue);
  if (!isRunning(run) || !run.ask) throw new DocketError('Nothing waits on you here.');
  mustOwn(ctx, who, run.agent);
  const kind = run.ask.kind;
  log(ctx, issue.id, 'decided', by, '', '', `${kind}: ${yes ? 'yes' : 'no'}${words ? `: ${words}` : ''}`);
  if (kind === 'merge') {
    if (!yes) {
      await sendDecide(ctx, run, 'merge', false, by);
      return 'Left open: merge it on GitHub when you want; Docket follows.';
    }
    const at = ctx.now() + UNDO_MS;
    ctx.db.update(runs).set({ mergeAt: at, updated: ctx.now() }).where(eq(runs.id, run.id)).run();
    await ctx.jobs.mergeOk(run.id, by, UNDO_MS);
    return `Merging in ${UNDO_MS / 1000} s.`;
  }
  if (kind === 'question') {
    if (!words) throw new DocketError('Write your answer first.');
    await sendDecide(ctx, run, 'question', true, by, words);
    return 'Sent to the agent.';
  }
  if (kind === 'stop') {
    ctx.db.update(runs).set({ ask: null, updated: ctx.now() }).where(eq(runs.id, run.id)).run();
    if (yes) await stopRun(ctx, issue, by, 'stopped on its owner’s word');
    return yes ? 'Stopping its T3 chat.' : 'It finishes this run.';
  }
  // its chat went quiet: yes nudges it (the agent sends a "continue"), no stops the run here at once, freeing its slot
  if (kind === 'stalled') {
    if (yes) {
      await sendDecide(ctx, run, 'stalled', true, by);
      return 'Nudged: it carries on.';
    }
    await stopRun(ctx, issue, by, 'stopped: its chat went quiet');
    return 'Stopping its T3 chat. Its worktree is kept.';
  }
  await sendDecide(ctx, run, kind, yes, by, words);
  if (kind === 'plan')
    return words ? 'Sent: it plans again.' : yes ? 'Approved: it starts the work.' : 'Declined: the run stops.';
  return yes ? 'Yes, sent.' : 'No, sent.';
}

export async function undo(ctx: Ctx, who: PersonWho, issue: IssueRow): Promise<string> {
  const run = runOf(ctx, issue);
  if (!isRunning(run) || !run.mergeAt) throw new DocketError('Nothing to undo.');
  mustOwn(ctx, who, run.agent);
  if (run.mergeAt <= ctx.now() || !(await ctx.jobs.undoMerge(run.id))) {
    throw new DocketError('Too late to undo: it is merging.');
  }
  ctx.db.update(runs).set({ mergeAt: 0, updated: ctx.now() }).where(eq(runs.id, run.id)).run();
  log(ctx, issue.id, 'decided', `person:${who.email}`, '', '', 'merge: undone');
  return 'Undone: nothing was merged.';
}

// The merge-ok job: the Undo window passed, so the yes goes to the agent.
export async function mergeOkRan(ctx: Ctx, runId: string, by: string): Promise<void> {
  const run = ctx.db.select().from(runs).where(eq(runs.id, runId)).get();
  if (run?.stage !== 'merge_ok' || !run.mergeAt) return; // undone, stopped, or merged meanwhile
  ctx.db.update(runs).set({ mergeAt: 0, updated: ctx.now() }).where(eq(runs.id, run.id)).run();
  await sendDecide(ctx, run, 'merge', true, by);
}

// What follows a person's or an agent's move of an issue: a running run moved out of its stage's status stops; one in
// a Ready status may start; one moved back to Backlog or Ready after its run ended is ready for a new one.
export async function moved(
  ctx: Ctx,
  issue: IssueRow,
  board: BoardRow,
  role: StatusRole | null,
  by: Who,
  cause?: MoveCause,
): Promise<void> {
  const was = runOf(ctx, issue);
  const key = whoKey(by);
  if (isRunning(was) && ROLE_OF_STAGE[was.stage] !== role) {
    const to = statusById(ctx, board.id, issue.status)?.name ?? 'another status';
    // a move made in Linear never stops a run: its owner is asked, Stop or Keep
    if (cause === 'linear')
      await askStop(ctx, was, issue, board, `It was moved to ${to} in Linear while it works on it. Stop the run?`, by);
    else await stopRun(ctx, issue, key, `moved to ${to}`);
  }
  if (issue.start && role !== 'ready') setStart(ctx, issue, null);
  const run = runOf(ctx, issue);
  if (run && !isRunning(run) && (role === 'ready' || role === 'backlog')) {
    ctx.db.update(issues).set({ run: '' }).where(eq(issues.id, issue.id)).run();
  }
  if (role === 'ready') await readied(ctx, fresh(ctx, issue.id), board, by);
  if (role === 'ready') await pickUp(ctx, board.id);
  if (closed(ctx, issue)) await released(ctx, issue.id);
}

// The run's agent's owner is asked whether to stop it (the card offers Stop or Keep) and told.
async function askStop(ctx: Ctx, run: RunRow, issue: IssueRow, board: BoardRow, text: string, by: Who): Promise<void> {
  const ask = { kind: 'stop' as const, text, at: ctx.now() };
  ctx.db.update(runs).set({ ask, updated: ctx.now() }).where(eq(runs.id, run.id)).run();
  const owner = ownerOf(ctx, run.agent);
  if (owner) await addNotice(ctx, { person: owner, board, issue, kind: 'ask', by });
}

// What follows a new assignee: the agent taken off a running run stops it (its owner's call when someone else did it);
// whoever it is for now is told; an agent given an issue in Ready may start it.
export async function assigned(
  ctx: Ctx,
  before: IssueRow,
  after: IssueRow,
  board: BoardRow,
  by: Who,
  cause?: MoveCause,
): Promise<void> {
  const run = runOf(ctx, before);
  const key = whoKey(by);
  if (isRunning(run) && !(after.assignee?.kind === 'agent' && after.assignee.agent === run.agent)) {
    const owner = ownerOf(ctx, run.agent);
    if (cause !== 'linear' && by.kind === 'person' && by.email === owner) {
      await stopRun(ctx, before, key, 'taken off the agent');
    } else {
      const where = cause === 'linear' ? ' in Linear' : '';
      await askStop(
        ctx,
        run,
        after,
        board,
        `It was taken off the agent${where} while it works on it. Stop the run?`,
        by,
      );
    }
  } else if (isRunning(run) && run.ask?.kind === 'stop') {
    ctx.db.update(runs).set({ ask: null, updated: ctx.now() }).where(eq(runs.id, run.id)).run();
  }
  if (before.start && after.assignee?.kind !== 'agent') setStart(ctx, after, null);
  const now = after.assignee;
  if (now?.kind === 'person') await addNotice(ctx, { person: now.email, board, issue: after, kind: 'assigned', by });
  if (now?.kind === 'agent') {
    const owner = ownerOf(ctx, now.agent);
    if (owner) await addNotice(ctx, { person: owner, board, issue: after, kind: 'assigned', by });
    const status = statusById(ctx, board.id, after.status);
    if (status?.role === 'ready') await readied(ctx, fresh(ctx, after.id), board, by);
  }
}

export async function archived(ctx: Ctx, issue: IssueRow, by: Who): Promise<void> {
  await stopRun(ctx, issue, whoKey(by), 'archived');
  if (issue.start) setStart(ctx, issue, null);
  await released(ctx, issue.id);
}

// The line a card shows about its run, and whom it waits on (a board whose people merge by hand: a PR ready to merge
// waits on the agent's owner, on GitHub).
export function waitsOn(
  ctx: Ctx,
  issue: IssueRow,
  run: RunRow | undefined,
  viewer: string,
  board: BoardRow,
): '' | 'you' | 'someone' | 'stuck' {
  const agent = issue.assignee?.kind === 'agent' ? issue.assignee.agent : (run?.agent ?? '');
  const owner = ownerOf(ctx, agent);
  const byHand = run?.stage === 'merge_ok' && board.pipeline.merge === 'never';
  const asks = issue.start?.state === 'ask' || (isRunning(run) && run.ask !== null) || byHand;
  if (asks) return owner === viewer ? 'you' : 'someone';
  if (run?.stage === 'failed' || run?.halt?.state === 'stuck' || issue.linearSync.state === 'error') return 'stuck';
  if (stuckQueued(run, ctx.now())) return 'stuck';
  return '';
}
