// A synced board's runs against Linear's moves: a pull or re-sync that read Linear before Docket's own move reached it
// must not undo the move (nor stop the run), an integration's move never stops a run, and a person's later move does.
import { describe, expect, test } from 'bun:test';
import type { Stage } from '@agentlab/core/docket-model';
import { setPipeline, statusesOf } from '#docket/src/features/boards/index.ts';
import { historyOf } from '#docket/src/history.ts';
import { createIssue, get, moveIssue } from '#docket/src/features/issues/index.ts';
import { pull, push, repair } from '#docket/src/linear/sync.ts';
import { report, runOf } from '#docket/src/runs.ts';
import { OMAR, SARA, person } from '../../support/helpers.ts';
import { OMAR_L, boardOf, changeInLinear, connected } from '../../support/linear-fake.ts';

async function running() {
  const s = await connected('');
  const { w, deps, linear, board } = s;
  setPipeline(w.ctx, person(SARA), board, { repo: 'acme/app' });
  const role = (r: string) => statusesOf(w.ctx, board).find((st) => st.role === r)?.id ?? '';
  const made = await createIssue(w.ctx, person(OMAR), boardOf(w, board), {
    title: 'Fix login',
    assignee: { kind: 'agent', agent: 'omar' },
  });
  await push(w.ctx, deps, board, made.id);
  await moveIssue(w.ctx, person(OMAR), made.id, role('ready'));
  const say = async (stage: Stage, extra = {}) => {
    w.tick();
    const runId = runOf(w.ctx, get(w.ctx, made.id))?.id ?? '';
    await report(w.ctx, 'omar', { runId, stage, atMs: w.clock.now, detail: '', ...extra });
  };
  await say('planning');
  await say('working');
  await push(w.ctx, deps, board, made.id); // Linear has it in Working, moved by the key's user
  const lin = [...linear.issues.values()].find((i) => i.id === get(w.ctx, made.id).linearId);
  if (!lin) throw new Error('not in Linear');
  linear.clock = w.clock.now - 5_000; // Linear's clock agrees with Docket's
  const pr = { repo: 'acme/app', number: 7, url: 'https://github.com/acme/app/pull/7', state: 'draft' };
  const pushes = w.jobs.pushed.length;
  await say('pr_open', { pr });
  expect(get(w.ctx, made.id).status).toBe(role('review'));
  expect(w.jobs.pushed.length).toBe(pushes + 1); // the run's own move goes to Linear too
  return { ...s, issue: made.id, lin: lin.id, role };
}

function stage(s: Awaited<ReturnType<typeof running>>): Stage | undefined {
  return runOf(s.w.ctx, get(s.w.ctx, s.issue))?.stage;
}

describe('Linear moves and a running run', () => {
  test('a re-sync that read Linear before Docket’s move reached it keeps the move and the run', async () => {
    const s = await running();
    // Linear's GitHub integration links the PR meanwhile: the issue is newer, its state (Working) is not
    changeInLinear(s.linear, s.lin, {
      attachments: [{ id: 'a-1', url: 'https://github.com/acme/app/pull/7', title: 'PR', pr: null }],
    });
    s.w.tick();
    await repair(s.w.ctx, s.deps, s.board);
    await pull(s.w.ctx, s.deps, s.board);
    expect(get(s.w.ctx, s.issue).status).toBe(s.role('review'));
    expect(stage(s)).toBe('pr_open');
    expect(historyOf(s.w.ctx, s.issue).some((h) => h.kind === 'moved' && h.by === 'Linear')).toBe(false);
  });

  test('Docket’s own push still on its way echoes as the key’s user and is never taken over Docket’s move', async () => {
    const s = await running();
    // Linear shows a move by the key's user after Docket's, to a state Docket has since left: its own earlier push
    changeInLinear(s.linear, s.lin, {
      stateId: 's-doing',
      stateType: 'started',
      stateName: 'In Progress',
      stateChange: {
        at: new Date(s.w.clock.now + 1_000).toISOString(),
        person: { id: 'u-me', email: 'sara@work.example' },
      },
    });
    expect(get(s.w.ctx, s.issue).linearSync.state).toBe('pending');
    await pull(s.w.ctx, s.deps, s.board);
    expect(get(s.w.ctx, s.issue).status).toBe(s.role('review'));
    expect(stage(s)).toBe('pr_open');
  });

  test('a move Linear’s integration made later never stops the run: Docket’s status goes back to Linear', async () => {
    const s = await running();
    s.linear.clock = s.w.clock.now + 5_000;
    changeInLinear(s.linear, s.lin, {
      stateId: 's-doing',
      stateType: 'started',
      stateName: 'In Progress',
      stateChange: { at: new Date(s.w.clock.now + 5_000).toISOString(), person: null },
    });
    const pushes = s.w.jobs.pushed.length;
    await pull(s.w.ctx, s.deps, s.board);
    expect(get(s.w.ctx, s.issue).status).toBe(s.role('review'));
    expect(stage(s)).toBe('pr_open');
    expect(historyOf(s.w.ctx, s.issue)[0]?.detail).toContain('Linear moved it on its own');
    expect(s.w.jobs.pushed.length).toBe(pushes + 1);
  });

  test('a person’s later move in Linear stops the run, said to be theirs', async () => {
    const s = await running();
    await push(s.w.ctx, s.deps, s.board, s.issue); // Docket's move reached Linear
    s.linear.clock = s.w.clock.now + 5_000;
    changeInLinear(s.linear, s.lin, {
      stateId: 's-doing',
      stateType: 'started',
      stateName: 'In Progress',
      stateChange: { at: new Date(s.w.clock.now + 5_000).toISOString(), person: { id: OMAR_L.id, email: OMAR } },
    });
    await pull(s.w.ctx, s.deps, s.board);
    expect(get(s.w.ctx, s.issue).status).toBe(s.role('working'));
    expect(stage(s)).toBe('stopping');
    const stop = historyOf(s.w.ctx, s.issue).find((h) => h.kind === 'stage' && h.to === 'stopping');
    expect(stop?.detail).toBe('moved to In Progress');
    expect(stop?.by).toBe('Omar'); // the person who moved it in Linear, not the key's owner
  });
});
