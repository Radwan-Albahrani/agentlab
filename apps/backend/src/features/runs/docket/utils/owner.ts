// What the agent's owner does with a run: Start, Resume, Stop, an answer to what it asks, Undo of a merge, and a card
// moved. Each is a request to the agent; nothing here writes what the agent reports.
import {
  RESUME_WORDS,
  RESUMABLE_OF,
  ROLE_OF_STAGE,
  stuckQueued,
  UNDO_MS,
  type Ask,
  type MoveCause,
  type Resumable,
  type StatusRole,
} from '@agentlab/core/docket-model';
import { eq, inArray } from 'drizzle-orm';
import { ownerOf, whoKey, type BoardRow, type IssueRow, type PersonWho, type Who } from '../../../../docket/access.ts';
import { DocketError, type Ctx } from '../../../../entry/docket/ctx.ts';
import { issuesWhere } from '../../../../docket/db/rows.ts';
import { boards, issues } from '../../../../docket/db/schema.ts';
import { log } from '../../../../docket/history.ts';
import { identifier } from '../../../../docket/inbox.ts';
import { roleStatus, statusById } from '../../../boards/index.ts';
import { approve } from './approval.ts';
import { closed } from './blockers.ts';
import { isRunning, runOf, runsOf } from './current.ts';
import { fresh, pushLinear, setStart } from './follow.ts';
import { askStop, pickUp, readied, released, restartQueued, startRun, stopRun } from './pipeline.ts';
import { causeOf, waitingStop } from './requests.ts';
import type { RunRow } from './rows.ts';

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
  return RESUMABLE_OF[run.resumeTo];
}

// The agent owner's Resume: the run goes on in its own row, back to the chat and plan it left, where Start begins as if
// there were none.
export async function resume(ctx: Ctx, who: PersonWho, issue: IssueRow, board: BoardRow): Promise<string> {
  const run = runOf(ctx, issue);
  const to = resumeOf(run);
  if (!run || !to) throw new DocketError('Nothing to resume here: Start it instead.');
  mustOwn(ctx, who, run.agent);
  if (!board.pipeline.on) throw new DocketError('The pipeline is off on this board.');
  await startRun(ctx, issue, board, `person:${who.email}`, run);
  approve(ctx, issue, who.email);
  return `Resumed: ${RESUME_WORDS[to]}, in the chat that holds its plan.`;
}

// The agent owner leaves a failed or stopped run as it is: Needs you stops listing it, and Resume goes.
export function dismissResume(ctx: Ctx, who: PersonWho, issue: IssueRow): string {
  const run = runOf(ctx, issue);
  if (!run || !resumeOf(run)) throw new DocketError('Nothing to dismiss here.');
  mustOwn(ctx, who, run.agent);
  ctx.runs.save(run.id, { dismissed: true });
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
  const over = ctx.runs.ofAgents(agents, ['failed', 'stopped']);
  const rows = issuesWhere(
    ctx.db,
    inArray(
      issues.id,
      over.map((r) => r.issue),
    ),
  );
  const issueOf = new Map(rows.map((i) => [i.id, i]));
  const current = runsOf(ctx, rows);
  for (const run of over) {
    const kind = resumeOf(run);
    const issue = issueOf.get(run.issue);
    if (!kind || !issue || current.get(issue.id)?.id !== run.id || issue.archived || closed(ctx, issue)) continue;
    const board = ctx.db.select().from(boards).where(eq(boards.id, issue.board)).get();
    if (!board) continue;
    const about = { issue: identifier(board, issue), board: board.key, title: issue.title };
    out.push({ ...about, stage: run.stage as 'failed' | 'stopped', kind, agent: run.agent, at: run.updated });
  }
  return out;
}

export async function stop(ctx: Ctx, who: PersonWho, issue: IssueRow): Promise<string> {
  const run = runOf(ctx, issue);
  if (!isRunning(run)) throw new DocketError('It is not running.');
  mustOwn(ctx, who, run.agent);
  await stopRun(ctx, issue, `person:${who.email}`, 'stopped by its owner');
  return 'Stopping its T3 chat. Its worktree is kept.';
}

// The agent's owner's answer on its way to the agent: a request, shown over the ask until a report shows it taken.
async function sendDecide(ctx: Ctx, run: RunRow, ask: Ask, yes: boolean, by: string, text = ''): Promise<void> {
  const stored = ctx.runs.reported(run.id);
  const request = ctx.runs.ask({
    run: run.id,
    kind: 'decide',
    cause: causeOf(by),
    by,
    payload: { ask, yes, askText: stored?.ask?.text ?? '', ...(text ? { text } : {}) },
  });
  await ctx.jobs.dispatch({
    call: 'decide',
    request: request.id,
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
    ctx.runs.save(run.id, { mergeAt: ctx.now() + UNDO_MS, updated: ctx.now() });
    await ctx.jobs.mergeOk(run.id, by, UNDO_MS);
    return `Merging in ${UNDO_MS / 1000} s.`;
  }
  if (kind === 'question') {
    if (!words) throw new DocketError('Write your answer first.');
    await sendDecide(ctx, run, 'question', true, by, words);
    return 'Sent to the agent.';
  }
  if (kind === 'stop') {
    const asked = waitingStop(ctx, run.id);
    if (asked) ctx.runs.update(asked.id, { state: 'refused', why: yes ? 'its owner OK’d it' : 'its owner kept it' });
    if (yes) await stopRun(ctx, issue, by, 'stopped on its owner’s word', 'unassigned');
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
  ctx.runs.save(run.id, { mergeAt: 0, updated: ctx.now() });
  log(ctx, issue.id, 'decided', `person:${who.email}`, '', '', 'merge: undone');
  return 'Undone: nothing was merged.';
}

// The merge-ok job: the Undo window passed, so the yes goes to the agent.
export async function mergeOkRan(ctx: Ctx, runId: string, by: string): Promise<void> {
  const run = ctx.runs.run(runId);
  if (run?.stage !== 'merge_ok' || !run.mergeAt) return; // undone, stopped, or merged meanwhile
  ctx.runs.save(run.id, { mergeAt: 0, updated: ctx.now() });
  await sendDecide(ctx, run, 'merge', true, by);
}

// What follows a person's or an agent's move of an issue: a running run moved out of its stage's status stops; one in
// a Ready status may start.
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
    if (cause === 'linear') {
      await askStop(ctx, was, issue, board, `It was moved to ${to} in Linear while it works on it. Stop the run?`, by);
    } else await stopRun(ctx, issue, key, `moved to ${to}`);
  }
  if (issue.start && role !== 'ready') setStart(ctx, issue, null);
  if (role === 'ready') await readied(ctx, fresh(ctx, issue.id), board, by);
  if (role === 'ready') await pickUp(ctx, board.id);
  if (closed(ctx, issue)) await released(ctx, issue.id);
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
