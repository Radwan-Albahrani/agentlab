// A synced board's runs against Linear's moves: a pull or re-sync that read Linear before Docket's own move reached it
// must not undo the move (nor stop the run), and no move made in Linear stops a run: its owner is asked Stop or Keep.
import { describe, expect, test } from 'bun:test';
import type { Stage } from '@agentlab/core/docket-model';
import { setPipeline, statusesOf } from '#backend/src/features/boards/index.ts';
import { eq } from 'drizzle-orm';
import { history } from '#backend/src/docket/db/schema.ts';
import { historyOf } from '#backend/src/docket/history.ts';
import { createIssue, get, moveIssue } from '#backend/src/features/issues/index.ts';
import { pull, repair } from '#backend/src/features/linear-sync/utils/pull.ts';
import { push } from '#backend/src/features/linear-sync/utils/push.ts';
import { decide, report, runOf } from '#backend/src/features/runs/docket/index.ts';
import { OMAR, SARA, person } from '../../support/docket/helpers.ts';
import { OMAR_L, boardOf, changeInLinear, connected } from '../../support/docket/linear-fake.ts';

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

  test('a person’s later move in Linear moves the card but never stops the run: its owner is asked, Stop or Keep', async () => {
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
    expect(stage(s)).toBe('pr_open');
    const issue = get(s.w.ctx, s.issue);
    const ask = runOf(s.w.ctx, issue)?.ask;
    expect(ask?.kind).toBe('stop');
    expect(ask?.text).toContain('in Linear');
    const rows = s.w.ctx.db.select().from(history).where(eq(history.issue, s.issue)).all();
    const moved = rows.findLast((h) => h.kind === 'moved' && h.to === 'In Progress');
    expect(moved?.cause).toBe('linear');
    // Keep: the question goes and the run goes on
    await decide(s.w.ctx, person(OMAR), issue, boardOf(s.w, s.board), false, '');
    expect(runOf(s.w.ctx, get(s.w.ctx, s.issue))?.ask).toBeNull();
    expect(stage(s)).toBe('pr_open');
  });

  test('Stop on the question stops the run', async () => {
    const s = await running();
    await push(s.w.ctx, s.deps, s.board, s.issue);
    s.linear.clock = s.w.clock.now + 5_000;
    changeInLinear(s.linear, s.lin, {
      stateId: 's-doing',
      stateType: 'started',
      stateName: 'In Progress',
      stateChange: { at: new Date(s.w.clock.now + 5_000).toISOString(), person: { id: OMAR_L.id, email: OMAR } },
    });
    await pull(s.w.ctx, s.deps, s.board);
    const issue = get(s.w.ctx, s.issue);
    await decide(s.w.ctx, person(OMAR), issue, boardOf(s.w, s.board), true, '');
    expect(stage(s)).toBe('stopping');
  });

  test('Docket’s own last push is the echo: the state it sent, read back later, is no move', async () => {
    const s = await running();
    await push(s.w.ctx, s.deps, s.board, s.issue); // Review sent, ledgered with Linear's time
    const sent = s.linear.issues.get(s.lin);
    // read back by a later pull, with a state change no newer than the push, by the key's user
    changeInLinear(s.linear, s.lin, {
      stateChange: { at: sent?.updatedAt ?? '', person: { id: 'u-me', email: 'sara@work.example' } },
    });
    s.linear.issues.set(s.lin, {
      ...(s.linear.issues.get(s.lin) as NonNullable<typeof sent>),
      updatedAt: sent?.updatedAt ?? '',
    });
    await pull(s.w.ctx, s.deps, s.board);
    expect(get(s.w.ctx, s.issue).status).toBe(s.role('review'));
    expect(stage(s)).toBe('pr_open');
  });
});
