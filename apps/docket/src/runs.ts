// The card pipeline as the service sees it. The run itself lives in the assignee agent (its machine, its chats); here
// are when one starts (an issue assigned to an agent comes into a Ready status on a board with the pipeline on), what
// each report moves (the issue follows its stage), what its agent's owner answers (a merge's yes after a 6 s Undo), and
// when one stops (moved out, taken off the agent, archived).
import {
  actorKey,
  canMove,
  ROLE_OF_STAGE,
  RUNNING,
  UNDO_MS,
  type Ask,
  type Stage,
  type StatusRole,
} from '@agentlab/docket';
import type { toAgent, toDocket } from '@agentlab/contracts/docket-link';
import { and, eq, inArray } from 'drizzle-orm';
import type { z } from 'zod';
import { ownerOf, whoKey, type BoardRow, type IssueRow, type PersonWho, type Who } from './access.ts';
import { newId, projectsOf, roleStatus, statusById } from './boards.ts';
import { DocketError, hubLink, type Ctx } from './ctx.ts';
import { boards, issues, runs, type PendingStart } from './db/schema.ts';
import { log, nameOf } from './history.ts';
import { addNotice, identifier } from './inbox.ts';
import { positionBefore } from './positions.ts';

export type RunRow = typeof runs.$inferSelect;
type Report = z.output<(typeof toDocket)['report']['input']>;
type Brief = z.input<(typeof toAgent)['startRun']['input']>['issue'];

export function isRunning(run: RunRow | undefined): run is RunRow {
  return run !== undefined && RUNNING.includes(run.stage);
}

export function runOf(ctx: Ctx, issue: IssueRow): RunRow | undefined {
  return issue.run ? ctx.db.select().from(runs).where(eq(runs.id, issue.run)).get() : undefined;
}

export function brief(ctx: Ctx, issue: IssueRow, board: BoardRow): Brief {
  return {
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
  const row = ctx.db.select().from(issues).where(eq(issues.id, id)).get();
  if (!row) throw new DocketError('No such issue.', 404);
  return row;
}

// The issue's status follows its run's stage (blocked, stopped and failed leave it where it is).
function follow(ctx: Ctx, issue: IssueRow, board: BoardRow, stage: Stage, by: string): void {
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
  log(ctx, issue.id, 'moved', by, from?.name ?? '', to.name);
}

function repoOf(ctx: Ctx, issue: IssueRow, board: BoardRow): string {
  const project = projectsOf(ctx, board.id).find((p) => p.id === issue.project);
  return project?.repo || board.pipeline.repo;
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
  ctx.db.update(issues).set({ start }).where(eq(issues.id, issue.id)).run();
}

// Starts the issue's run on its agent now: a run row, the issue in Working, and the call to the agent (a job).
export async function startRun(ctx: Ctx, issue: IssueRow, board: BoardRow, by: string): Promise<RunRow> {
  if (issue.assignee?.kind !== 'agent') throw new DocketError('Assign it to an agent first.');
  if (isRunning(runOf(ctx, issue))) throw new DocketError('It is already running.');
  const repo = repoOf(ctx, issue, board);
  if (!repo) throw new DocketError('Give it a project with a repository first (or the board a default one).');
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
    pr: null,
    ask: null,
    mergeAt: 0,
    by,
    started: now,
    updated: now,
  };
  ctx.db.insert(runs).values(run).run();
  ctx.db.update(issues).set({ run: run.id, start: null }).where(eq(issues.id, issue.id)).run();
  log(ctx, issue.id, 'stage', by, '', 'queued', `attempt ${attempt}`);
  follow(ctx, issue, board, 'queued', by);
  await ctx.jobs.dispatch({
    call: 'startRun',
    agent,
    issue: issue.id,
    input: {
      runId: run.id,
      issue: brief(ctx, issue, board),
      ...(issue.assignee.companion ? { companion: issue.assignee.companion } : {}),
      settings: { repo, plans: board.pipeline.plans, merge: board.pipeline.merge, rounds: board.pipeline.rounds },
    },
  });
  return run;
}

export function textOf(issue: Pick<IssueRow, 'title' | 'body'>): string {
  return `${issue.title}\n${issue.body}`;
}

// Why the agent's owner must OK the issue's text before a run: someone else (a colleague, an agent, Linear) wrote it
// or changed it since they did. '' : the text is theirs.
export function unapproved(ctx: Ctx, issue: IssueRow, owner: string): string {
  if (issue.approved?.by === owner && issue.approved.text === textOf(issue)) return '';
  const writer = issue.approved?.by ? `person:${issue.approved.by}` : issue.linearId ? '' : actorKey(issue.creator);
  return `${writer ? nameOf(ctx, writer) : 'Someone else'} wrote it: it runs on this text, as it is now.`;
}

function approve(ctx: Ctx, issue: IssueRow, owner: string): void {
  ctx.db
    .update(issues)
    .set({ approved: { by: owner, text: textOf(issue) } })
    .where(eq(issues.id, issue.id))
    .run();
}

async function askStart(ctx: Ctx, issue: IssueRow, board: BoardRow, owner: string, by: string, why: string) {
  setStart(ctx, issue, { state: 'ask', by, at: ctx.now(), why });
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
  let why = '';
  if (!repoOf(ctx, issue, board)) why = 'It needs a project with a repository first.';
  else if (!byOwner) why = `${nameOf(ctx, whoKey(by))} readied it.`;
  else why = unapproved(ctx, issue, owner);
  if (!why && board.pipeline.start === 'ask') why = 'The board starts runs on your Start.';
  if (why) {
    await askStart(ctx, issue, board, owner, whoKey(by), why);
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

// A run of `agent` on `board` ended: the next issue waiting for a slot starts (urgent first, then by its place).
export async function nextWaiting(ctx: Ctx, agent: string, board: BoardRow): Promise<void> {
  if (activeRuns(ctx, agent, board.id).length >= board.pipeline.wip) return;
  const waiting = ctx.db
    .select()
    .from(issues)
    .where(and(eq(issues.board, board.id), eq(issues.archived, false)))
    .all()
    .filter((i) => i.start?.state === 'wip' && i.assignee?.kind === 'agent' && i.assignee.agent === agent)
    .sort((a, b) => (a.priority || 5) - (b.priority || 5) || a.position - b.position);
  const owner = ownerOf(ctx, agent) ?? '';
  for (const next of waiting) {
    // its text changed while it waited (someone else's edit): its owner OKs it first
    const why = unapproved(ctx, next, owner);
    if (why) {
      await askStart(ctx, next, board, owner, next.start?.by ?? 'pipeline', why);
      continue;
    }
    await startRun(ctx, next, board, next.start?.by ?? 'pipeline');
    return;
  }
}

export function boardRow(ctx: Ctx, id: string): BoardRow {
  const board = ctx.db.select().from(boards).where(eq(boards.id, id)).get();
  if (!board) throw new DocketError('No such board.', 404);
  return board;
}

// A report from the agent that runs it: the stage moves (only along the stages), and the issue follows.
export async function report(ctx: Ctx, agent: string, input: Report): Promise<void> {
  const run = ctx.db.select().from(runs).where(eq(runs.id, input.runId)).get();
  if (!run || run.agent !== agent) throw new DocketError(`No run ${input.runId} of ${agent}.`, 404);
  if (input.stage !== run.stage && !canMove(run.stage, input.stage)) {
    throw new DocketError(`A run can’t go from ${run.stage} to ${input.stage}.`, 409);
  }
  const issue = fresh(ctx, run.issue);
  const board = boardRow(ctx, issue.board);
  const over = !RUNNING.includes(input.stage);
  const ask = over ? null : input.ask ? { kind: input.ask.kind, text: input.ask.text, at: ctx.now() } : null;
  ctx.db
    .update(runs)
    .set({
      stage: input.stage,
      detail: input.detail,
      ...(input.pr ? { pr: input.pr } : {}),
      ask,
      ...(input.stage === 'merge_ok' ? {} : { mergeAt: 0 }),
      updated: ctx.now(),
    })
    .where(eq(runs.id, run.id))
    .run();
  const by = `agent:${agent}`;
  if (input.stage !== run.stage) log(ctx, issue.id, 'stage', by, run.stage, input.stage, input.detail);
  if (issue.run === run.id) follow(ctx, issue, board, input.stage, by);
  const owner = ownerOf(ctx, agent);
  if (ask && owner && (run.ask?.kind !== ask.kind || run.ask.text !== ask.text)) {
    log(ctx, issue.id, 'asked', by, '', '', `${ask.kind}: ${ask.text.slice(0, 300)}`);
    await addNotice(ctx, { person: owner, board, issue, kind: 'ask', by: { kind: 'agent', agent } });
  }
  if (over) await nextWaiting(ctx, agent, board);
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
  await startRun(ctx, issue, board, `person:${who.email}`);
  approve(ctx, issue, who.email);
  return 'Started: it plans first.';
}

// Stops the run here at once (the card shows it) and tells the agent (a job, retried while its link is down).
export async function stopRun(ctx: Ctx, issue: IssueRow, by: string, why: string): Promise<boolean> {
  const run = runOf(ctx, issue);
  if (!isRunning(run) || !canMove(run.stage, 'stopped')) return false;
  ctx.db
    .update(runs)
    .set({ stage: 'stopped', ask: null, mergeAt: 0, updated: ctx.now() })
    .where(eq(runs.id, run.id))
    .run();
  await ctx.jobs.undoMerge(run.id);
  log(ctx, issue.id, 'stage', by, run.stage, 'stopped', why);
  await ctx.jobs.dispatch({ call: 'stopRun', agent: run.agent, issue: issue.id, input: { runId: run.id, by } });
  await nextWaiting(ctx, run.agent, boardRow(ctx, issue.board));
  return true;
}

export async function stop(ctx: Ctx, who: PersonWho, issue: IssueRow): Promise<string> {
  const run = runOf(ctx, issue);
  if (!isRunning(run)) throw new DocketError('It is not running.');
  mustOwn(ctx, who, run.agent);
  await stopRun(ctx, issue, `person:${who.email}`, 'stopped by its owner');
  return 'Stopped. Its worktree is kept.';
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
    ctx.db.update(issues).set({ status: backlog.id, entered: ctx.now() }).where(eq(issues.id, issue.id)).run();
    log(ctx, issue.id, 'moved', by, '', backlog.name, 'not started');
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
    ctx.db.update(runs).set({ mergeAt: at }).where(eq(runs.id, run.id)).run();
    await ctx.jobs.mergeOk(run.id, by, UNDO_MS);
    return `Merging in ${UNDO_MS / 1000} s.`;
  }
  if (kind === 'question') {
    if (!words) throw new DocketError('Write your answer first.');
    await sendDecide(ctx, run, 'question', true, by, words);
    return 'Sent to the agent.';
  }
  if (kind === 'stop') {
    ctx.db.update(runs).set({ ask: null }).where(eq(runs.id, run.id)).run();
    if (yes) await stopRun(ctx, issue, by, 'taken off the agent');
    return yes ? 'Stopped.' : 'It finishes this run.';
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
  ctx.db.update(runs).set({ mergeAt: 0 }).where(eq(runs.id, run.id)).run();
  log(ctx, issue.id, 'decided', `person:${who.email}`, '', '', 'merge: undone');
  return 'Undone: nothing was merged.';
}

// The merge-ok job: the Undo window passed, so the yes goes to the agent.
export async function mergeOkRan(ctx: Ctx, runId: string, by: string): Promise<void> {
  const run = ctx.db.select().from(runs).where(eq(runs.id, runId)).get();
  if (run?.stage !== 'merge_ok' || !run.mergeAt) return; // undone, stopped, or merged meanwhile
  ctx.db.update(runs).set({ mergeAt: 0 }).where(eq(runs.id, run.id)).run();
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
): Promise<void> {
  const was = runOf(ctx, issue);
  const key = whoKey(by);
  if (isRunning(was) && ROLE_OF_STAGE[was.stage] !== role) {
    await stopRun(ctx, issue, key, `moved to ${statusById(ctx, board.id, issue.status)?.name ?? 'another status'}`);
  }
  if (issue.start && role !== 'ready') setStart(ctx, issue, null);
  const run = runOf(ctx, issue);
  if (run && !isRunning(run) && (role === 'ready' || role === 'backlog')) {
    ctx.db.update(issues).set({ run: '' }).where(eq(issues.id, issue.id)).run();
  }
  if (role === 'ready') await readied(ctx, fresh(ctx, issue.id), board, by);
}

// What follows a new assignee: the agent taken off a running run stops it (its owner's call when someone else did it);
// whoever it is for now is told; an agent given an issue in Ready may start it.
export async function assigned(ctx: Ctx, before: IssueRow, after: IssueRow, board: BoardRow, by: Who): Promise<void> {
  const run = runOf(ctx, before);
  const key = whoKey(by);
  if (isRunning(run) && !(after.assignee?.kind === 'agent' && after.assignee.agent === run.agent)) {
    const owner = ownerOf(ctx, run.agent);
    if (by.kind === 'person' && by.email === owner) await stopRun(ctx, before, key, 'taken off the agent');
    else {
      const ask = {
        kind: 'stop' as const,
        text: 'It was taken off the agent while it works on it. Stop the run?',
        at: ctx.now(),
      };
      ctx.db.update(runs).set({ ask }).where(eq(runs.id, run.id)).run();
      if (owner) await addNotice(ctx, { person: owner, board, issue: after, kind: 'ask', by });
    }
  } else if (isRunning(run) && run.ask?.kind === 'stop') {
    ctx.db.update(runs).set({ ask: null }).where(eq(runs.id, run.id)).run();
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
  if (run?.stage === 'failed' || issue.linearSync.state === 'error') return 'stuck';
  return '';
}
