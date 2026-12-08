// The card pipeline as Docket drives it: when a run starts (an issue assigned to an agent comes into a Ready status on a
// board with the pipeline on, the agent has room, its owner OKs it where the pipeline asks, no open issue blocks it),
// what follows a new assignee, and when a run stops. Each is a request to the agent; the run itself lives there.
import { canMove, RUNNING, type MoveCause } from '@agentlab/core/docket-model';
import { priorityRank } from '@agentlab/core/docket-rules';
import { and, desc, eq, gte } from 'drizzle-orm';
import { ownerOf, whoKey, type BoardRow, type IssueRow, type Who } from '../../../../docket/access.ts';
import { DocketError, type Ctx } from '../../../../entry/docket/ctx.ts';
import { issueById, issuesWhere, newId, saveIssue } from '../../../../docket/db/rows.ts';
import { comments, history, issues, links, relations, type RequestPayload } from '../../../../docket/db/schema.ts';
import { log } from '../../../../docket/history.ts';
import { addNotice } from '../../../../docket/inbox.ts';
import { brief } from '../../../../docket/utils/brief.ts';
import { projectsOf, statusById, statusesOf } from '../../../boards/index.ts';
import type { RequestRow } from '../repository.ts';
import { askStart, unapprovedBy } from './approval.ts';
import { closed, waitingOn } from './blockers.ts';
import { isRunning, runOf } from './current.ts';
import { boardRow, follow, fresh, pushLinear, setStart } from './follow.ts';
import { causeOf, waitingStop } from './requests.ts';
import type { RunRow } from './rows.ts';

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
  return ctx.runs.ofAgents([agent], RUNNING).filter((r) => ids.has(r.issue));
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

// The call that has the agent start (or, for a run it has queued, look again at) the issue's run, or go back to the
// chat and plan an over run left (`resume`: it fails the run when it has none).
async function callStart(
  ctx: Ctx,
  issue: IssueRow,
  board: BoardRow,
  run: RunRow,
  request: RequestRow,
  resume = false,
): Promise<void> {
  if (issue.assignee?.kind !== 'agent') return;
  const repo = repoOf(ctx, issue, board); // none: the agent picks one of its workspace's
  await ctx.jobs.dispatch({
    call: 'startRun',
    request: request.id,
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
      // runs of before a run went on in its own row: an agent that finds the chat in one of them goes back to it
      earlier: ctx.runs
        .idsOf(issue.id, 201)
        .filter((id) => id !== run.id)
        .slice(0, 200),
    },
  });
}

// Starts the issue's run on its agent now: a new run with the issue in Working, or (`again`) its over run asked to go on
// in its own row, and the call to the agent (a job, retried until the agent has it).
export async function startRun(
  ctx: Ctx,
  issue: IssueRow,
  board: BoardRow,
  by: string,
  again?: RunRow,
): Promise<RunRow> {
  if (issue.assignee?.kind !== 'agent') throw new DocketError('Assign it to an agent first.');
  if (isRunning(runOf(ctx, issue))) throw new DocketError('It is already running.');
  if (closed(ctx, issue)) throw new DocketError('It is closed: agents only start open issues.');
  const blockers = waitingOn(ctx, issue.id);
  if (blockers.length) throw new DocketError(`Waiting on ${blockers.join(', ')}: it starts when they close.`);
  const now = ctx.now();
  const attempt = again ? again.attempt + 1 : ctx.runs.countOf(issue.id) + 1;
  const run: RunRow = again
    ? { ...again, attempt }
    : {
        id: newId(),
        issue: issue.id,
        agent: issue.assignee.agent,
        companion: issue.assignee.companion ?? '',
        attempt,
        stage: 'queued',
        detail: '',
        picked: '',
        pr: null,
        ask: null,
        halt: null,
        wait: null,
        resumeTo: '',
        stopCause: '',
        stopBy: '',
        seq: 0,
        mergeAt: 0,
        dismissed: false,
        started: now,
        updated: now,
      };
  if (again) ctx.runs.save(run.id, { attempt });
  else ctx.runs.create(run);
  const request = ctx.runs.ask({ run: run.id, kind: again ? 'resume' : 'start', cause: causeOf(by), by });
  saveIssue(ctx.db, issue.id, { start: null });
  log(ctx, issue.id, 'stage', by, '', 'queued', again ? `attempt ${attempt}, resumed` : `attempt ${attempt}`);
  await follow(ctx, issue, board, 'queued', by);
  await callStart(ctx, issue, board, run, request, again !== undefined);
  return ctx.runs.run(run.id) ?? run;
}

// A queued run that is stuck, started again by its owner: the agent is called again, and puts back its lost step or
// looks at once whether what held it still does; its clock starts over, so it shows waiting until the agent says.
export async function restartQueued(
  ctx: Ctx,
  issue: IssueRow,
  board: BoardRow,
  run: RunRow,
  by: string,
): Promise<void> {
  const request = ctx.runs.ask({ run: run.id, kind: 'start', cause: causeOf(by), by });
  log(ctx, issue.id, 'stage', by, 'queued', 'queued', 'tried again');
  await callStart(ctx, issue, board, run, request);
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
  let about = byOwner ? unapprovedBy(issue, owner) : ({ reason: 'readied', who: whoKey(by) } as const);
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
// urgent first, then in Ready's order, while the agent has room (wip). Another person's (Linear's too), a blocked, a
// waiting or a closed one is never taken; one taken off the agent or moved out of Ready waits until it comes into
// Ready again.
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
    .sort((a, b) => priorityRank(a.priority) - priorityRank(b.priority) || a.position - b.position);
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
  ).sort((a, b) => priorityRank(a.priority) - priorityRank(b.priority) || a.position - b.position);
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

// A run of `agent` on `board` ended: the next issue waiting for a slot starts (urgent first, then by its place).
export async function nextWaiting(ctx: Ctx, agent: string, board: BoardRow): Promise<void> {
  if (activeRuns(ctx, agent, board.id).length >= board.pipeline.wip) return;
  const owner = ownerOf(ctx, agent) ?? '';
  for (const next of inLine(ctx, agent, board.id)) {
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

// The run is stopping at once (it goes no further) and the agent is asked, by a job retried while its link is down; its
// chats show requesting until the agent reports what T3 did with the stop, and it is stopped only once the agent saw
// T3 settle them.
export async function stopRun(
  ctx: Ctx,
  issue: IssueRow,
  by: string,
  why: string,
  cause: RequestRow['cause'] = causeOf(by),
): Promise<boolean> {
  const run = runOf(ctx, issue);
  if (!isRunning(run) || !canMove(run.stage, 'stopping')) return false;
  const payload: RequestPayload = { text: why };
  ctx.runs.save(run.id, { mergeAt: 0 });
  const request = ctx.runs.ask({ run: run.id, kind: 'stop', cause, by, payload });
  await ctx.jobs.undoMerge(run.id);
  log(ctx, issue.id, 'stage', by, run.stage, 'stopping', why);
  await ctx.jobs.dispatch({
    call: 'stopRun',
    request: request.id,
    agent: run.agent,
    issue: issue.id,
    input: { runId: run.id, by },
  });
  await nextWaiting(ctx, run.agent, boardRow(ctx, issue.board));
  await pickUp(ctx, issue.board);
  return true;
}

// The run's agent's owner is asked whether to stop it (the card offers Stop or Keep) and told.
export async function askStop(
  ctx: Ctx,
  run: RunRow,
  issue: IssueRow,
  board: BoardRow,
  text: string,
  by: Who,
): Promise<void> {
  if (waitingStop(ctx, run.id)) return;
  ctx.runs.ask({
    run: run.id,
    kind: 'stop',
    cause: 'unassigned',
    by: whoKey(by),
    payload: { waitsOwner: true, askText: text },
  });
  const owner = ownerOf(ctx, run.agent);
  if (owner) await addNotice(ctx, { person: owner, board, issue, kind: 'ask', by });
}

// What follows a new assignee: the agent taken off a running run stops it (its owner's call when someone else did it,
// and always when it was done in Linear); whoever it is for now is told; an agent given an issue in Ready may start it.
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
  const waiting = run ? waitingStop(ctx, run.id) : undefined;
  if (isRunning(run) && !(after.assignee?.kind === 'agent' && after.assignee.agent === run.agent)) {
    const owner = ownerOf(ctx, run.agent);
    if (cause !== 'linear' && by.kind === 'person' && by.email === owner) {
      await stopRun(ctx, before, key, 'taken off the agent', 'unassigned');
    } else {
      const where = cause === 'linear' ? ' in Linear' : '';
      const text = `It was taken off the agent${where} while it works on it. Stop the run?`;
      await askStop(ctx, run, after, board, text, by);
    }
  } else if (waiting) {
    ctx.runs.update(waiting.id, { state: 'refused', why: 'given back to the agent' });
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
  await stopRun(ctx, issue, whoKey(by), 'archived', 'archived');
  if (issue.start) setStart(ctx, issue, null);
  await released(ctx, issue.id);
}
