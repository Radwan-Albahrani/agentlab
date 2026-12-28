// A merged run's pull request: offered for watching to the owner of the run's agent, and, on a board that watches merged
// work, asked of that agent by itself.
import { describe, expect, test } from 'bun:test';
import { setPipeline } from '#tests/backend/support/docket/legacy/boards.ts';
import { boardView, createIssue } from '#tests/backend/support/docket/legacy/issues.ts';
import {
  IDRIS,
  SARA,
  linkHandlers,
  person,
  refused,
  teamBoard,
  world,
  type World,
} from '#tests/backend/support/docket/helpers.ts';

const PR = { repo: 'acme/app', number: 7, url: 'https://github.com/acme/app/pull/7' };
const SARAS = { kind: 'agent', agent: 'sara' } as const;
const IDRISS = { kind: 'agent', agent: 'idris' } as const;

async function setup(pipeline: Parameters<typeof setPipeline>[3] = {}, github = 'Acme/App') {
  const w = world();
  for (const agent of ['sara', 'idris']) w.ctx.companions.setCompanions(agent, [], [], [{ folder: 'app', github }]);
  const made = await teamBoard(w);
  const board = {
    ...made,
    pipeline: await setPipeline(w.ctx, person(SARA), made.id, { repo: 'acme/app', ...pipeline }),
  };
  const ready = w.ctx.boards.statuses(made.id).find((s) => s.role === 'ready')?.id ?? '';
  const work = async (title: string, assignee: typeof SARAS | typeof IDRISS = SARAS) => {
    const who = assignee === IDRISS ? IDRIS : SARA; // only an agent's owner starts it
    const issue = await createIssue(w.ctx, person(who), board, { title, status: ready, assignee });
    return { issue, runId: w.ctx.runs.idsOf(issue.id, 1)[0] ?? '' };
  };
  return { w, board, work };
}

const merged = (w: World, runId: string, agent = 'sara', seq = 1) =>
  linkHandlers(w, agent).report({
    runId,
    stage: 'merged',
    atMs: w.clock.now,
    detail: '',
    pr: PR,
    seq,
    caughtUp: true,
  });

const asked = (w: World) => w.jobs.dispatched.filter((d) => d.call === 'watchMerged');

const watcher = async (w: World, board: string, id: string, email: string) =>
  (await boardView(w.ctx, person(email), board)).issues.find((c) => c.id === id)?.watcher;

describe('the offer to watch merged work', () => {
  test('is for the owner of the run’s agent alone, and only once merged', async () => {
    const { w, board, work } = await setup();
    const { issue, runId } = await work('Ship it');
    expect(await watcher(w, board.key, issue.id, SARA)).toBe('');
    await merged(w, runId);
    expect(await watcher(w, board.key, issue.id, SARA)).toBe('sara');
    expect(await watcher(w, board.key, issue.id, IDRIS)).toBe('');
  });

  test('is not made for a repository the agent does not have', async () => {
    const { w, board, work } = await setup({}, 'acme/other');
    const { issue, runId } = await work('Ship it');
    await merged(w, runId);
    expect(await watcher(w, board.key, issue.id, SARA)).toBe('');
  });

  test('is not made for a followed run, which its watch follows already', async () => {
    const { w } = await setup();
    const { issue } = await linkHandlers(w, 'sara').file({ runId: 'fix-1', title: 'A fix', body: '' });
    await merged(w, 'fix-1');
    expect(await watcher(w, issue.board.key, issue.id ?? '', SARA)).toBe('');
  });
});

describe('a board that watches merged work', () => {
  test('is off until its owner says so, and then asks the board’s own agent once per pull request', async () => {
    const off = await setup();
    await merged(off.w, (await off.work('Ship it')).runId);
    expect(asked(off.w)).toEqual([]);

    const { w, work } = await setup({ watch: true });
    const { issue, runId } = await work('Ship it');
    await merged(w, runId);
    await merged(w, runId); // the same report again
    await merged(w, runId, 'sara', 2); // and the agent saying it once more
    expect(asked(w)).toEqual([{ call: 'watchMerged', agent: 'sara', issue: issue.id, input: { runId, pr: PR.url } }]);
  });

  test('leaves another agent’s runs to their owner’s tap', async () => {
    const { w, board, work } = await setup({ watch: true });
    const { issue, runId } = await work('Idris’s', IDRISS);
    await merged(w, runId, 'idris');
    expect(asked(w)).toEqual([]);
    expect(await watcher(w, board.key, issue.id, IDRIS)).toBe('idris');
  });

  test('never asks for a followed run', async () => {
    const { w } = await setup();
    const { issue } = await linkHandlers(w, 'sara').file({ runId: 'fix-1', title: 'A fix', body: '' });
    await setPipeline(w.ctx, person(SARA), issue.board.id, { watch: true });
    await merged(w, 'fix-1');
    expect(asked(w)).toEqual([]);
  });

  test('takes the setter’s agent when none is picked, and needs one', async () => {
    const { w, board } = await setup();
    expect((await setPipeline(w.ctx, person(SARA), board.id, { watch: true })).agent).toBe('sara');
    await refused(setPipeline(w.ctx, person(IDRIS), board.id, { watch: false }), 'board');
  });
});
