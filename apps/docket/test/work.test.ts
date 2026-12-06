// The Agents page's look at Docket: each of the viewer's own agents' runs going now, what waits on its owner, and what it
// ended in the last six hours; never another person's agents, admins included.
import { describe, expect, test } from 'bun:test';
import type { Stage } from '@agentlab/docket';
import { setPipeline, statusesOf } from '../src/boards.ts';
import { createIssue, get, moveIssue } from '../src/issues.ts';
import { report, runOf } from '../src/runs.ts';
import { RECENT_MS, work } from '../src/work.ts';
import { ADA, OMAR, SARA, person, teamBoard, world } from './helpers.ts';

const OMARS = { kind: 'agent', agent: 'omar' } as const;

async function setup() {
  const w = world();
  const made = await teamBoard(w);
  const pipeline = setPipeline(w.ctx, person(SARA), made.id, { repo: 'acme/app', wip: 5 });
  const board = { ...made, pipeline };
  const statuses = statusesOf(w.ctx, board.id);
  const role = (r: string) => statuses.find((s) => s.role === r)?.id ?? '';
  const say = async (issue: string, stage: Stage, extra = {}) => {
    w.tick();
    const runId = runOf(w.ctx, get(w.ctx, issue))?.id ?? '';
    await report(w.ctx, 'omar', { runId, stage, at: w.clock.now, detail: '', ...extra });
  };
  const started = async (title: string) => {
    const issue = await createIssue(w.ctx, person(OMAR), board, { title, assignee: OMARS });
    await moveIssue(w.ctx, person(OMAR), issue.id, role('ready'));
    return issue.id;
  };
  return { w, board, role, say, started };
}

const omarsOf = (email: string, w: ReturnType<typeof world>) =>
  work(w.ctx, email).agents.find((a) => a.agent === 'omar');

describe('an agent’s work', () => {
  test('its runs going now, with their stage, note and what waits on its owner', async () => {
    const { w, say, started } = await setup();
    const a = await started('Rate-limit the API');
    await say(a, 'planning');
    await say(a, 'working', { detail: 'Running the tests' });
    const b = await started('Cache the board');
    await say(b, 'planning');
    await say(b, 'plan_ok', { ask: { kind: 'plan', text: 'Touch auth.ts' } });
    const shown = omarsOf(OMAR, w);
    expect(shown?.runs.map((r) => [r.identifier, r.title, r.stage, r.note, r.ask?.kind ?? ''])).toEqual([
      ['ENG-2', 'Cache the board', 'plan_ok', '', 'plan'],
      ['ENG-1', 'Rate-limit the API', 'working', 'Running the tests', ''],
    ]);
    expect(shown?.runs[0]?.ask?.text).toBe('Touch auth.ts');
  });

  test('an issue waiting on its owner’s Start is a run with no stage yet', async () => {
    const { w, board, role } = await setup();
    await createIssue(w.ctx, person(SARA), board, { title: 'Retry webhooks', assignee: OMARS, status: role('ready') });
    expect(omarsOf(OMAR, w)?.runs).toMatchObject([
      { identifier: 'ENG-1', stage: null, ask: { kind: 'start', text: 'Sara readied it.' } },
    ]);
  });

  test('what it merged or failed in the last six hours, newest first, and nothing older', async () => {
    const { w, say, started } = await setup();
    const old = await started('Old one');
    await say(old, 'failed', { detail: 'it broke' });
    w.tick(RECENT_MS + 1000);
    const a = await started('Fix the login');
    for (const stage of ['planning', 'working', 'pr_open', 'reviewing', 'merge_ok', 'merging', 'merged'] as Stage[]) {
      await say(a, stage, stage === 'pr_open' ? { pr: { repo: 'acme/app', number: 3, url: 'https://x/3' } } : {});
    }
    const b = await started('Retry webhooks');
    await say(b, 'failed', { detail: 'it broke' });
    const shown = omarsOf(OMAR, w);
    expect(shown?.done.map((r) => r.identifier)).toEqual(['ENG-2']);
    expect(shown?.failed.map((r) => r.identifier)).toEqual(['ENG-3']);
    expect(shown?.runs).toEqual([]);
  });

  test('only the viewer’s own agents: a colleague and an admin see none of omar’s', async () => {
    const { w, say, started } = await setup();
    await say(await started('Secret work'), 'planning');
    expect(work(w.ctx, SARA).agents.map((a) => a.agent)).toEqual(['sara']);
    expect(work(w.ctx, SARA).agents[0]?.runs).toEqual([]);
    expect(work(w.ctx, ADA).agents).toEqual([]);
  });
});
