// What an agent works on by itself, filed over its link: an issue on its own owner's board (made when they have none),
// assigned to it and Working, with the run it reports on under the id it gave.
import { describe, expect, test } from 'bun:test';
import { CallError } from '@agentlab/core';
import { createBoard, deleteBoard } from '#tests/backend/support/docket/legacy/boards.ts';
import { moveIssues } from '#tests/backend/support/docket/legacy/issues.ts';
import {
  IDRIS,
  SARA,
  linkHandlers,
  person,
  teamBoard,
  world,
  type World,
} from '#tests/backend/support/docket/helpers.ts';

const TASK = { runId: 'fix-1', title: 'Fix the\nlogin loop', body: 'It redirects twice.' };

const file = (w: World, agent: string, input = TASK) => linkHandlers(w, agent).file(input);

const privateBoards = (w: World, email: string) =>
  w.ctx.boards.all().filter((b) => b.kind === 'private' && b.owner === email);

const failure = async (work: Promise<unknown>) => {
  const error: unknown = await work.then(
    () => undefined,
    (e: unknown) => e,
  );
  return error instanceof CallError ? error.status : undefined;
};

describe('filing what an agent works on', () => {
  test('makes the owner’s board when they have none, with the issue Working on it and its run', async () => {
    const w = world();
    expect(privateBoards(w, IDRIS)).toEqual([]);
    const { issue } = await file(w, 'idris');
    const [board] = privateBoards(w, IDRIS);
    expect(issue).toMatchObject({ title: 'Fix the login loop', body: TASK.body, board: { id: board?.id } });
    const row = w.ctx.issues.find(issue.identifier);
    expect(row).toMatchObject({ assignee: { kind: 'agent', agent: 'idris' } });
    const status = w.ctx.boards.statuses(board?.id ?? '').find((s) => s.id === row?.status);
    expect(status?.role).toBe('working');
    expect(w.ctx.runs.idsOf(row?.id ?? '', 5)).toEqual(['fix-1']);
    expect(w.ctx.runs.reported('fix-1')).toMatchObject({ agent: 'idris', stage: 'queued', attempt: 1 });
    expect(w.jobs.calls('startRun')).toEqual([]); // the agent starts it: Docket asks nothing of it
    expect(privateBoards(w, SARA)).toEqual([]);
  });

  test('the same run id gives the same issue, and one board and one run', async () => {
    const w = world();
    const first = await file(w, 'idris');
    const again = await file(w, 'idris', { ...TASK, title: 'Another name' });
    expect(again.issue.identifier).toBe(first.issue.identifier);
    expect(privateBoards(w, IDRIS)).toHaveLength(1);
    const row = w.ctx.issues.find(first.issue.identifier);
    expect(w.ctx.runs.idsOf(row?.id ?? '', 5)).toEqual(['fix-1']);
  });

  test('one the person moved is still that issue', async () => {
    const w = world();
    const team = await teamBoard(w);
    const first = await file(w, 'idris');
    // a running one can't be moved
    const failed = { runId: 'fix-1', stage: 'failed', atMs: w.clock.now, detail: '', seq: 1 } as const;
    await linkHandlers(w, 'idris').report({ ...failed, caughtUp: true });
    await moveIssues(w.ctx, person(IDRIS), [first.issue.identifier], team.key);
    const moved = await file(w, 'idris');
    expect(moved.issue).toMatchObject({ id: first.issue.id, board: { id: team.id } });
  });

  test('one whose board the person deleted is answered as deleted, and never filed again', async () => {
    const w = world();
    const { issue } = await file(w, 'idris');
    await deleteBoard(w.ctx, person(IDRIS), issue.board.key, issue.board.key);
    expect(await failure(file(w, 'idris'))).toBe(410);
    expect(privateBoards(w, IDRIS)).toEqual([]);
  });

  test('a report of a run that went on before its card was filed is taken, whatever its stage', async () => {
    const w = world();
    await file(w, 'idris');
    const report = { runId: 'fix-1', stage: 'reviewing', atMs: w.clock.now, detail: '', seq: 4 } as const;
    await linkHandlers(w, 'idris').report({ ...report, caughtUp: true });
    expect(w.ctx.runs.reported('fix-1')?.stage).toBe('reviewing');
    // only the first one: after it, a run moves along its stages like any other
    const back = { ...report, stage: 'queued', seq: 5, caughtUp: true } as const;
    expect(await failure(linkHandlers(w, 'idris').report(back))).toBe(409);
  });

  test('makes the agents’ board of its own, beside the boards the owner has', async () => {
    const w = world();
    await teamBoard(w);
    const mine = createBoard(w.ctx, person(IDRIS), 'private', 'ME', 'Mine');
    const { issue } = await file(w, 'idris');
    expect(issue.board.id).not.toBe(mine.id);
    expect(privateBoards(w, IDRIS)).toHaveLength(2);
  });

  test('its run is reported like any card’s', async () => {
    const w = world();
    const { issue } = await file(w, 'idris');
    const report = { runId: 'fix-1', stage: 'planning', atMs: w.clock.now, detail: '', seq: 1 } as const;
    await linkHandlers(w, 'idris').report(report);
    expect(w.ctx.runs.reported('fix-1')?.stage).toBe('planning');
    expect(w.ctx.issues.find(issue.identifier)).toBeDefined();
  });

  test('only for an agent of the cluster, on its own owner’s board, and never another agent’s run', async () => {
    const w = world();
    expect(await failure(file(w, 'mallory'))).toBe(403);
    await file(w, 'idris');
    expect(await failure(file(w, 'sara'))).toBe(404);
    expect(privateBoards(w, SARA)).toEqual([]);
    const { issue } = await file(w, 'sara', { ...TASK, runId: 'fix-2' });
    expect(issue.board.id).toBe(privateBoards(w, SARA)[0]?.id ?? '');
  });
});
