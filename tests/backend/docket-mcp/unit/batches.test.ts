// Many issues in one call, a whole change in one call, and the slips that used to cost an agent a second try.
import { describe, expect, test } from 'bun:test';
import { TOOLS, type Tool } from '@agentlab/core/docket-model';
import { Context, Effect } from 'effect';
import { DocketMcpService } from '#backend/src/features/docket-mcp/index.ts';
import { setGrant } from '#tests/backend/support/docket/legacy/boards.ts';
import { IDRIS, agentWho, person, teamBoard, world } from '#tests/backend/support/docket/helpers.ts';

type Message = Record<string, unknown>;

async function setup(tools: Tool[] = [...TOOLS]) {
  const w = world();
  const board = await teamBoard(w);
  w.ctx.companions.setCompanions('idris', tools, []);
  await setGrant(w.ctx, person(IDRIS), board.id, 'idris', 'work');
  const mcp = Context.get(w.services, DocketMcpService);
  let id = 0;
  const rpc = (method: string, params: Message) =>
    Effect.runPromise(mcp.handle(agentWho('idris', IDRIS), 't-own', { jsonrpc: '2.0', id: ++id, method, params }));
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  const call = async (name: string, args: Message) => {
    const answer = await rpc('tools/call', { name, arguments: args });
    const result = answer?.['result'] as { content: { text: string }[]; isError?: boolean };
    const text = result.content[0]?.text ?? '';
    return { text, error: result.isError === true, json: (result.isError ? {} : JSON.parse(text)) as Message };
  };
  const issue = (key: string) => w.ctx.issues.find(key) as NonNullable<ReturnType<typeof w.ctx.issues.find>>;
  const status = (key: string) => w.ctx.boards.statuses(board.id).find((s) => s.id === issue(key).status)?.name;
  return { call, issue, status };
}

describe('create_issues', () => {
  test('makes a plan three levels deep in one call, each under the issue its parent names', async () => {
    const { call, issue, status } = await setup();
    const made = await call('create_issues', {
      board: 'ENG',
      issues: [
        { title: 'Build the shop' },
        { title: 'Payments', parent: '#1', status: 'todo' },
        { title: 'Refunds', parent: '#2', priority: '2' },
        { title: 'Search', parent: 'ENG-1' },
      ],
    });
    expect(made.json).toEqual({
      created: [
        { issue: 'ENG-1', title: 'Build the shop' },
        { issue: 'ENG-2', title: 'Payments' },
        { issue: 'ENG-3', title: 'Refunds' },
        { issue: 'ENG-4', title: 'Search' },
      ],
    });
    expect(issue('ENG-2').parent).toBe(issue('ENG-1').id);
    expect(issue('ENG-3')).toMatchObject({ parent: issue('ENG-2').id, priority: 2 });
    expect(issue('ENG-4').parent).toBe(issue('ENG-1').id);
    expect(status('ENG-2')).toBe('Ready');
  });

  test('tells which were not made and why, the sub-issues of one too, and makes the rest', async () => {
    const { call } = await setup();
    const made = await call('create_issues', {
      board: 'ENG',
      issues: [
        { title: 'Lost', status: 'Nope' },
        { title: 'Under it', parent: '#1' },
        { title: 'Before its parent', parent: '#4' },
        { title: 'Fine' },
      ],
    });
    expect(made.json).toEqual({
      created: [{ issue: 'ENG-1', title: 'Fine' }],
      failed: [
        {
          title: 'Lost',
          why: 'No status Nope on this board. It has: Backlog, Ready, Working, Review, Done, Canceled.',
        },
        { title: 'Under it', why: 'Its parent #1 was not made before it.' },
        { title: 'Before its parent', why: 'Its parent #4 was not made before it.' },
      ],
    });
  });
});

describe('update_issues', () => {
  test('closes many issues and comments on another in one call, telling what it could not change', async () => {
    const { call, issue, status } = await setup();
    await call('create_issues', { board: 'ENG', issues: [{ title: 'A' }, { title: 'B' }, { title: 'C' }] });
    const out = await call('update_issues', {
      changes: [
        { issues: ['ENG-1', 'ENG-2', 'ENG-9'], status: 'Done' },
        { issues: ['ENG-3'], comment: 'Waits on the vendor.', priority: 'high' },
      ],
    });
    expect(out.json).toEqual({
      updated: [
        { issue: 'ENG-1', status: 'Done' },
        { issue: 'ENG-2', status: 'Done' },
        { issue: 'ENG-3', status: 'Backlog' },
      ],
      failed: [{ issue: 'ENG-9', why: 'No issue ENG-9 that you can see.' }],
    });
    expect([status('ENG-1'), status('ENG-2')]).toEqual(['Done', 'Done']);
    expect(issue('ENG-3').priority).toBe(2);
    const said = await call('list_comments', { issue: 'ENG-3' });
    expect(said.text).toContain('Waits on the vendor.');
  });

  test('keeps each grant: no status without move_issue, no comment without comment', async () => {
    const { call, status } = await setup(['get_issue', 'create_issue', 'update_issue']);
    await call('create_issue', { board: 'ENG', title: 'A' });
    const out = await call('update_issues', {
      changes: [
        { issues: ['ENG-1'], status: 'Done' },
        { issues: ['ENG-1'], comment: 'Hi', title: 'B' },
      ],
    });
    expect(out.text).toContain('(move_issue)');
    expect(out.text).toContain('(comment)');
    expect(out.json['updated']).toEqual([]);
    expect(status('ENG-1')).toBe('Backlog');
    expect((await call('get_issue', { issue: 'ENG-1' })).json['title']).toBe('A');
  });

  test('takes at most 50 issues, so a call answers in time', async () => {
    const { call } = await setup();
    const many = Array.from({ length: 30 }, (_, i) => `ENG-${i + 1}`);
    const out = await call('update_issues', {
      changes: [
        { issues: many, status: 'Done' },
        { issues: many, priority: 1 },
      ],
    });
    expect(out).toMatchObject({ error: true });
    expect(out.text).toContain('At most 50 issues');
  });
});

describe('update_issue', () => {
  test('finishes an issue in one call: its status, a comment and its pull request', async () => {
    const { call, status } = await setup();
    await call('create_issue', { board: 'ENG', title: 'A' });
    const link = 'https://github.com/acme/api/pull/7';
    await call('update_issue', { issue: 'ENG-1', status: 'Done', comment: 'Shipped.', links: [link] });
    expect(status('ENG-1')).toBe('Done');
    const whole = (await call('get_issue', { issue: 'ENG-1' })).text;
    expect(whole).toContain('Shipped.');
    expect(whole).toContain(link);
  });

  test('changes part of a description and adds to its end, the rest as it was', async () => {
    const { call, issue } = await setup();
    await call('create_issue', { board: 'ENG', title: 'A', description: 'Login: open\nSearch: open\n\nNotes.' });
    await call('update_issue', {
      issue: 'ENG-1',
      description_edits: [{ old: 'Login: open', new: 'Login: done ($1 $&)' }],
      description_append: 'Next: search.',
    });
    expect(issue('ENG-1').body).toBe('Login: done ($1 $&)\nSearch: open\n\nNotes.\n\nNext: search.');
    const twice = await call('update_issue', { issue: 'ENG-1', description_edits: [{ old: 'earch', new: 'x' }] });
    expect(twice.text).toContain('more than once');
    const none = await call('update_issue', { issue: 'ENG-1', description_edits: [{ old: 'Billing', new: 'x' }] });
    expect(none.text).toContain('has no “Billing”');
    const both = await call('update_issue', { issue: 'ENG-1', description: 'New', description_append: 'x' });
    expect(both).toMatchObject({ error: true });
    expect(issue('ENG-1').body).toStartWith('Login: done');
  });
});

describe('what an agent means', () => {
  test.each([
    ['In Review', 'Review'],
    ['in progress', 'Working'],
    ['Cancelled', 'Canceled'],
    ['completed', 'Done'],
    ['To-do', 'Ready'],
  ])('the status %s is %s', async (said, name) => {
    const { call, status } = await setup();
    await call('create_issue', { board: 'ENG', title: 'A' });
    await call('update_issue', { issue: 'ENG-1', status: said });
    expect(status('ENG-1')).toBe(name);
  });

  test('a priority as text, and the issue as identifier or id', async () => {
    const { call, issue } = await setup();
    await call('create_issue', { board: 'ENG', title: 'A', priority: '3' });
    expect(issue('ENG-1').priority).toBe(3);
    expect((await call('get_issue', { identifier: 'ENG-1' })).json['title']).toBe('A');
    expect((await call('get_issue', { id: 'ENG-1' })).json['title']).toBe('A');
  });
});
