// A board's optional Linear sync against an in-memory Linear: the owner's key kept 0600 (never in a job), the team
// picked, statuses following its workflow, pulls that make and update issues and bring comments, pushes that make and
// update Linear's, and both sides changing one issue settled by the newer change, said in its history.
import { describe, expect, test } from 'bun:test';
import { AuthenticationLinearError, NetworkLinearError } from '@linear/sdk';
import { eq } from 'drizzle-orm';
import { mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findBoard } from '../src/access.ts';
import { setGrant, statusesOf } from '../src/boards.ts';
import { comment, commentsOf, deleteComment, editComment, shareComment } from '../src/comments.ts';
import { issues } from '../src/db/schema.ts';
import { historyOf } from '../src/history.ts';
import { createIssue, editIssue, get } from '../src/issues.ts';
import type { IssueInput, LinearApi, LinearIssue, LinearStateRow, LinearTeam } from '../src/linear/api.ts';
import {
  importBoard,
  importStates,
  linearBoards,
  pull,
  push,
  runImport,
  setKey,
  setSettings,
  teamsFor,
  type LinearDeps,
} from '../src/linear/sync.ts';
import { OMAR, SARA, agentWho, person, refused, teamBoard, world, type World } from './helpers.ts';

const TEAM: LinearTeam = { id: 'team-1', key: 'LIN', name: 'Linear team' };
const STATES: LinearStateRow[] = [
  { id: 's-backlog', name: 'Backlog', type: 'backlog', color: '#bec2c8', position: 0 },
  { id: 's-todo', name: 'Todo', type: 'unstarted', color: '#e2e2e2', position: 1 },
  { id: 's-doing', name: 'In Progress', type: 'started', color: '#f2c94c', position: 2 },
  { id: 's-review', name: 'In Review', type: 'started', color: '#0f783c', position: 3 },
  { id: 's-done', name: 'Done', type: 'completed', color: '#5e6ad2', position: 4 },
  { id: 's-canceled', name: 'Canceled', type: 'canceled', color: '#95a2b3', position: 5 },
];

class FakeLinear implements LinearApi {
  readonly issues = new Map<string, LinearIssue>();
  readonly labels = [
    { id: 'l-bug', name: 'bug' },
    { id: 'l-agent', name: 'agent' },
  ];
  readonly keys: string[] = [];
  clock = Date.parse('2026-12-01T00:00:00Z');
  private n = 0;

  stamp(): string {
    this.clock += 1000;
    return new Date(this.clock).toISOString();
  }

  teamList: LinearTeam[] = [{ ...TEAM, issues: 3 }];
  teams(): Promise<LinearTeam[]> {
    return Promise.resolve(this.teamList);
  }
  states(): Promise<{ states: LinearStateRow[]; labels: { id: string; name: string }[] }> {
    return Promise.resolve({ states: STATES, labels: this.labels });
  }
  issuesSince(_team: string, label: string, since: string): Promise<LinearIssue[]> {
    return Promise.resolve(
      [...this.issues.values()].filter(
        (i) => i.updatedAt > since && (!label || i.labels.some((l) => l.toLowerCase() === label.toLowerCase())),
      ),
    );
  }
  add(fields: Partial<LinearIssue> = {}): LinearIssue {
    const n = ++this.n;
    const issue: LinearIssue = {
      id: `lin-${n}`,
      identifier: `LIN-${n}`,
      url: `https://linear.app/x/issue/LIN-${n}`,
      title: `Linear ${n}`,
      description: '',
      priority: 0,
      estimate: null,
      dueDate: null,
      updatedAt: this.stamp(),
      archived: false,
      stateId: 's-todo',
      stateType: 'unstarted',
      labels: ['agent'],
      comments: [],
      ...fields,
    };
    this.issues.set(issue.id, issue);
    return issue;
  }
  private apply(issue: LinearIssue, input: IssueInput): LinearIssue {
    const state = STATES.find((s) => s.id === input.stateId);
    const names = input.labelIds.map((id) => this.labels.find((l) => l.id === id)?.name ?? '');
    const next: LinearIssue = {
      ...issue,
      title: input.title,
      description: input.description,
      priority: input.priority,
      estimate: input.estimate,
      dueDate: input.dueDate,
      stateId: state?.id ?? issue.stateId,
      stateType: state?.type ?? issue.stateType,
      labels: names,
      updatedAt: this.stamp(),
    };
    this.issues.set(next.id, next);
    return next;
  }
  createIssue(_team: string, input: IssueInput): Promise<LinearIssue> {
    return Promise.resolve(this.apply(this.add(), input));
  }
  updateIssue(id: string, input: IssueInput): Promise<LinearIssue> {
    const issue = this.issues.get(id);
    if (!issue) return Promise.reject(new Error('Entity not found'));
    return Promise.resolve(this.apply(issue, input));
  }
  createComment(issue: string, body: string): Promise<string> {
    const found = this.issues.get(issue);
    const id = `c-${++this.n}`;
    if (found) found.comments.push({ id, body, createdAt: this.stamp(), userName: 'API', userEmail: '' });
    return Promise.resolve(id);
  }
  private commentOf(id: string) {
    return [...this.issues.values()]
      .flatMap((i) => i.comments.map((c) => ({ issue: i, c })))
      .find((x) => x.c.id === id);
  }
  updateComment(id: string, body: string): Promise<void> {
    const found = this.commentOf(id);
    if (!found) return Promise.reject(new Error('Entity not found'));
    found.c.body = body;
    return Promise.resolve();
  }
  deleteComment(id: string): Promise<void> {
    const found = this.commentOf(id);
    if (!found) return Promise.reject(new Error('Entity not found'));
    found.issue.comments = found.issue.comments.filter((c) => c.id !== id);
    return Promise.resolve();
  }
}

async function setup(): Promise<{ w: World; linear: FakeLinear; deps: LinearDeps; board: string }> {
  const w = world();
  w.clock.now = Date.parse('2026-12-02T00:00:00Z');
  const board = await teamBoard(w);
  const linear = new FakeLinear();
  const deps: LinearDeps = {
    secrets: mkdtempSync(join(tmpdir(), 'docket-secrets-')),
    api: (key) => {
      linear.keys.push(key);
      if (key === 'lin_api_down') throw new NetworkLinearError({ message: 'fetch failed' }, []);
      if (key !== 'lin_api_good') throw new AuthenticationLinearError({ message: 'Authentication required' }, []);
      return linear;
    },
  };
  return { w, linear, deps, board: board.id };
}

async function connected() {
  const s = await setup();
  await setKey(s.w.ctx, s.deps, person(SARA), s.board, 'lin_api_good');
  await setSettings(s.w.ctx, s.deps, person(SARA), s.board, {
    on: true,
    team: 'LIN',
    label: 'agent',
    comments: true,
  });
  await importStates(s.w.ctx, s.deps, person(SARA), s.board);
  return s;
}

function boardOf(w: World, id: string) {
  const board = findBoard(w.ctx, id);
  if (!board) throw new Error('no board');
  return board;
}

describe('connecting', () => {
  test('the owner’s key is checked, kept 0600 in the service’s secrets, and removed on request', async () => {
    const { w, deps, board, linear } = await setup();
    await refused(setKey(w.ctx, deps, person(OMAR), board, 'lin_api_good'), 'Only the board’s owners');
    await refused(setKey(w.ctx, deps, person(SARA), board, 'lin_api_bad'), 'Linear did not take');
    expect(await setKey(w.ctx, deps, person(SARA), board, 'lin_api_good')).toBe('Linear connected: pick a team.');
    const file = join(deps.secrets, 'linear', `${board}.key`);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(boardOf(w, board).linear).toMatchObject({ state: 'setup', teams: [TEAM] });
    const wrongTeam = { on: true, team: 'nope', label: '', comments: true };
    await refused(setSettings(w.ctx, deps, person(SARA), board, wrongTeam), 'Pick one of the key’s teams.');
    expect(
      await setSettings(w.ctx, deps, person(SARA), board, { on: true, team: 'LIN', label: '', comments: true }),
    ).toBe('Syncing with Linear team.');
    expect(w.jobs.scheduled.get(board)).toBe(true);
    expect(linearBoards(w.ctx)).toEqual([board]);
    expect(await setKey(w.ctx, deps, person(SARA), board, '')).toBe('Linear key removed; the board stays as it is.');
    expect(w.jobs.scheduled.get(board)).toBe(false);
    expect(linearBoards(w.ctx)).toEqual([]);
    expect(linear.keys.every((k) => k.startsWith('lin_api_'))).toBe(true);
  });

  test('the statuses follow the team’s workflow, each role on the first state of its type', async () => {
    const { w, board } = await connected();
    const statuses = statusesOf(w.ctx, board);
    expect(statuses.map((s) => [s.name, s.role, s.linear])).toEqual([
      ['Backlog', 'backlog', 's-backlog'],
      ['Todo', 'ready', 's-todo'],
      ['In Progress', 'working', 's-doing'],
      ['In Review', 'review', 's-review'],
      ['Done', 'done', 's-done'],
      ['Canceled', 'canceled', 's-canceled'],
    ]);
  });
});

describe('importing a board from Linear', () => {
  const IMPORT = { key: 'lin_api_good', team: 'team-1', kind: 'team' as const, name: 'Linear team' };

  test('a key not kept yet lists its teams with their counts; a bad key, Linear down or no team say so plainly', async () => {
    const { deps, linear } = await setup();
    expect(await teamsFor(deps, 'lin_api_good')).toEqual([{ ...TEAM, issues: 3 }]);
    await refused(teamsFor(deps, 'lin_api_bad'), 'Linear did not accept that key.');
    await refused(teamsFor(deps, 'lin_api_down'), 'Linear is not answering right now.');
    linear.teamList = [];
    await refused(teamsFor(deps, 'lin_api_good'), 'That key sees no Linear team.');
  });

  test('makes the board as the settings would: key kept, sync on, the team’s workflow, then the import job', async () => {
    const { w, deps } = await setup();
    const { board, job } = await importBoard(w.ctx, deps, person(SARA), IMPORT);
    expect(board).toMatchObject({ key: 'LIN', name: 'Linear team', kind: 'team', owner: SARA });
    expect(board.linear).toMatchObject({ on: true, team: 'team-1', label: '', comments: true, state: 'ok' });
    expect(statSync(join(deps.secrets, 'linear', `${board.id}.key`)).mode & 0o777).toBe(0o600);
    expect(statusesOf(w.ctx, board.id).map((s) => s.linear)).toEqual(STATES.map((s) => s.id));
    // no schedule until the import's own pull is done; the job knows only the board and whom it is for
    expect(w.jobs.scheduled.get(board.id)).toBe(false);
    expect(job).toBe(`import-${board.id}`);
    expect(w.jobs.imports).toEqual([{ board: board.id, person: SARA }]);
    expect(JSON.stringify(w.jobs.imports)).not.toContain('lin_api');

    const mine = await importBoard(w.ctx, deps, person(SARA), { ...IMPORT, kind: 'private', name: 'Mine' });
    expect(mine.board).toMatchObject({ key: 'LIN2', kind: 'private' }); // LIN is taken
    await refused(importBoard(w.ctx, deps, person(SARA), { ...IMPORT, team: 'nope' }), 'does not see this team');
    await refused(importBoard(w.ctx, deps, person(SARA), { ...IMPORT, key: 'lin_api_bad' }), 'did not accept');
    expect(findBoard(w.ctx, 'LIN3')).toBeUndefined(); // a refused import makes no board
  });

  test('the import pulls the whole team, not the last 90 days, saying how far it got, then starts the sync', async () => {
    const { w, deps, linear } = await setup();
    linear.add({ title: 'Old', updatedAt: '2025-01-01T00:00:00Z' });
    linear.add({ title: 'Older', updatedAt: '2024-06-01T00:00:00Z' });
    linear.add({ title: 'New' });
    const { board } = await importBoard(w.ctx, deps, person(SARA), IMPORT);
    const said: [number, number][] = [];
    const n = await runImport(w.ctx, deps, board.id, false, (done, total) => {
      said.push([done, total]);
      return Promise.resolve();
    });
    expect(n).toBe(3);
    expect(said).toEqual([
      [0, 3],
      [1, 3],
      [2, 3],
      [3, 3],
    ]);
    expect(
      w.ctx.db
        .select()
        .from(issues)
        .where(eq(issues.board, board.id))
        .all()
        .map((i) => i.title),
    ).toEqual(['Older', 'Old', 'New']);
    expect(w.jobs.scheduled.get(board.id)).toBe(true);
  });

  test('a failed try says why plainly; the sync starts only after the last one', async () => {
    const { w, deps, linear } = await setup();
    const { board } = await importBoard(w.ctx, deps, person(SARA), IMPORT);
    linear.issuesSince = () => Promise.reject(new NetworkLinearError({ message: 'fetch failed' }, []));
    const none = () => Promise.resolve();
    await refused(runImport(w.ctx, deps, board.id, false, none), 'Linear is not answering right now.');
    expect(w.jobs.scheduled.get(board.id)).toBe(false);
    await refused(runImport(w.ctx, deps, board.id, true, none), 'Linear is not answering right now.');
    expect(w.jobs.scheduled.get(board.id)).toBe(true);
  });
});

describe('pulling', () => {
  test('Linear’s issues of the team and label become Docket’s, with their comments; changes follow', async () => {
    const { w, deps, linear, board } = await connected();
    linear.add({
      title: 'From Linear',
      description: 'Body',
      priority: 2,
      estimate: 3,
      labels: ['agent', 'bug'],
      stateId: 's-doing',
      stateType: 'started',
      comments: [{ id: 'lc-1', body: 'Old note', createdAt: '2026-11-01T00:00:00Z', userName: 'Kim', userEmail: '' }],
    });
    linear.add({ labels: ['other'] }); // not the board's label
    expect(await pull(w.ctx, deps, board)).toBe(1);
    const statuses = statusesOf(w.ctx, board);
    const issue = get(w.ctx, findLinear(w, 'lin-1'));
    expect(issue).toMatchObject({
      title: 'From Linear',
      body: 'Body',
      priority: 2,
      estimate: 3,
      labels: ['bug'],
      status: statuses.find((s) => s.linear === 's-doing')?.id,
      linearKey: 'LIN-1',
      creator: { kind: 'person', email: SARA },
    });
    expect(commentsOf(w.ctx, issue.id).map((c) => [c.authorName, c.body, c.linear])).toEqual([
      ['Kim', 'Old note', true],
    ]);
    changeInLinear(linear, 'lin-1', { title: 'Renamed in Linear' });
    expect(await pull(w.ctx, deps, board)).toBe(1);
    expect(get(w.ctx, issue.id).title).toBe('Renamed in Linear');
    expect(historyOf(w.ctx, issue.id)[0]).toMatchObject({ by: 'Linear', kind: 'edited', detail: 'title' });
    expect(await pull(w.ctx, deps, board)).toBe(0); // nothing new since
    expect(boardOf(w, board).linear.state).toBe('ok');
  });

  test('a failing pull marks the board and the job fails with Linear’s reason', async () => {
    const { w, deps, linear, board } = await connected();
    linear.issuesSince = () => Promise.reject(new Error('Rate limited'));
    await refused(pull(w.ctx, deps, board), 'Rate limited');
    expect(boardOf(w, board).linear).toMatchObject({ state: 'error', note: 'Error: Rate limited' });
  });
});

describe('pushing', () => {
  test('an issue made with “also in Linear” is made there; edits and people’s comments follow', async () => {
    const { w, deps, linear, board } = await connected();
    const made = await createIssue(w.ctx, person(SARA), boardOf(w, board), {
      title: 'Ours',
      labels: ['bug'],
      linear: true,
    });
    expect(w.jobs.pushed).toEqual([{ board, issue: made.id }]);
    expect(get(w.ctx, made.id).linearSync.state).toBe('pending');
    await push(w.ctx, deps, board, made.id);
    const remote = [...linear.issues.values()].at(-1);
    expect(remote).toMatchObject({ title: 'Ours', labels: ['bug', 'agent'], stateId: 's-backlog' });
    expect(get(w.ctx, made.id)).toMatchObject({ linearKey: remote?.identifier, linearSync: { state: 'ok' } });
    await editIssue(w.ctx, person(SARA), made.id, { title: 'Ours, renamed' });
    await comment(w.ctx, person(OMAR), made.id, 'A person’s note');
    await push(w.ctx, deps, board, made.id);
    expect(linear.issues.get(remote?.id ?? '')).toMatchObject({ title: 'Ours, renamed' });
    expect(linear.issues.get(remote?.id ?? '')?.comments.map((c) => c.body)).toEqual(['**Omar:** A person’s note']);
    const plain = await createIssue(w.ctx, person(SARA), boardOf(w, board), { title: 'Docket only' });
    await push(w.ctx, deps, board, plain.id);
    expect([...linear.issues.values()].some((i) => i.title === 'Docket only')).toBe(false);
  });

  test('an edited or deleted comment follows to Linear; an agent’s goes only when its owner shares it', async () => {
    const { w, deps, linear, board } = await connected();
    setGrant(w.ctx, person(OMAR), board, 'omar', 'read');
    const made = await createIssue(w.ctx, person(SARA), boardOf(w, board), { title: 'Ours', linear: true });
    await push(w.ctx, deps, board, made.id);
    const remote = () => [...linear.issues.values()].at(-1)?.comments.map((c) => c.body);
    const note = await comment(w.ctx, person(OMAR), made.id, 'First words');
    const agents = await comment(w.ctx, agentWho('omar', OMAR), made.id, 'The agent’s view');
    await push(w.ctx, deps, board, made.id);
    expect(remote()).toEqual(['**Omar:** First words']);
    await editComment(w.ctx, person(OMAR), note.comment.id, 'Better words');
    await push(w.ctx, deps, board, made.id);
    expect(remote()).toEqual(['**Omar:** Better words']);
    await refused(shareComment(w.ctx, person(SARA), agents.comment.id), 'Only the agent’s owner');
    await shareComment(w.ctx, person(OMAR), agents.comment.id);
    await refused(shareComment(w.ctx, person(OMAR), agents.comment.id), 'already in Linear');
    await push(w.ctx, deps, board, made.id);
    expect(remote()).toEqual(['**Omar:** Better words', '**omar:** The agent’s view']);
    await deleteComment(w.ctx, person(OMAR), note.comment.id);
    await push(w.ctx, deps, board, made.id);
    expect(remote()).toEqual(['**omar:** The agent’s view']);
  });

  test('both sides changed it: the newer change wins and the history says so', async () => {
    const { w, deps, linear, board } = await connected();
    linear.add({ title: 'Shared' });
    await pull(w.ctx, deps, board);
    const id = findLinear(w, 'lin-1');
    w.tick(60_000); // Docket's clock is a day ahead of this Linear's: its edit is the newer
    await editIssue(w.ctx, person(SARA), id, { title: 'Docket’s title' });
    changeInLinear(linear, 'lin-1', { title: 'Linear’s title' });
    await pull(w.ctx, deps, board);
    expect(get(w.ctx, id).title).toBe('Docket’s title');
    expect(historyOf(w.ctx, id)[0]?.detail).toContain('Docket’s change is newer');
    await push(w.ctx, deps, board, id);
    expect(linear.issues.get('lin-1')?.title).toBe('Docket’s title');

    w.tick();
    await editIssue(w.ctx, person(SARA), id, { title: 'Docket again' });
    linear.clock = w.clock.now + 60_000; // now Linear's edit is the newer
    changeInLinear(linear, 'lin-1', { title: 'Linear wins' });
    await pull(w.ctx, deps, board);
    expect(get(w.ctx, id).title).toBe('Linear wins');
    expect(historyOf(w.ctx, id).some((h) => h.detail.includes('Linear’s change is newer and was kept'))).toBe(true);
  });

  test('a failed push marks the issue, and the job fails with Linear’s reason', async () => {
    const { w, deps, linear, board } = await connected();
    const made = await createIssue(w.ctx, person(SARA), boardOf(w, board), { title: 'Ours', linear: true });
    linear.createIssue = () => Promise.reject(new Error('Team archived'));
    await refused(push(w.ctx, deps, board, made.id), 'Team archived');
    expect(get(w.ctx, made.id).linearSync).toEqual({ state: 'error', note: 'Error: Team archived' });
  });
});

function findLinear(w: World, linearId: string): string {
  return w.ctx.db.select().from(issues).where(eq(issues.linearId, linearId)).get()?.id ?? '';
}

// Someone changes an issue in Linear.
function changeInLinear(linear: FakeLinear, id: string, fields: Partial<LinearIssue>): void {
  const issue = linear.issues.get(id);
  if (!issue) throw new Error(`no Linear issue ${id}`);
  linear.issues.set(id, { ...issue, ...fields, updatedAt: linear.stamp() });
}
