// The Docket MCP server as an agent's chats reach it over the link: a companion's chat lists and calls only its own
// tools, the agent's own chats get the set its owner chose, every tool runs with the agent's scope, and merging,
// archiving and stopping are never tools.
import { describe, expect, test } from 'bun:test';
import { TOOLS } from '@agentlab/docket';
import { setGrant, setPipeline, statusesOf } from '../src/boards.ts';
import { setCompanions } from '../src/companions.ts';
import { historyOf } from '../src/history.ts';
import { createIssue, findIssue, get } from '../src/issues.ts';
import { Mcp } from '../src/mcp/server.ts';
import { catalogue } from '../src/mcp/tools.ts';
import { runOf } from '../src/runs.ts';
import { OMAR, SARA, agentWho, person, teamBoard, world, type World } from './helpers.ts';

type Message = Record<string, unknown>;

class Chat {
  private id = 0;
  private readonly mcp: Mcp;
  private readonly who: ReturnType<typeof agentWho>;
  private readonly thread: string;

  constructor(mcp: Mcp, who: ReturnType<typeof agentWho>, thread: string) {
    this.mcp = mcp;
    this.who = who;
    this.thread = thread;
  }

  async ask(method: string, params: Message = {}): Promise<Message> {
    const answer = await this.mcp.handle(this.who, this.thread, { jsonrpc: '2.0', id: ++this.id, method, params });
    if (!answer) throw new Error('no answer');
    return answer;
  }

  async open(): Promise<void> {
    await this.ask('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test', version: '1' },
    });
    await this.mcp.handle(this.who, this.thread, { jsonrpc: '2.0', method: 'notifications/initialized' });
  }

  async tools(): Promise<string[]> {
    const answer = await this.ask('tools/list');
    return (answer['result'] as { tools: { name: string }[] }).tools.map((t) => t.name);
  }

  // A tool's text and whether it was an error.
  async call(name: string, args: Message): Promise<{ text: string; error: boolean; json: Message }> {
    const answer = await this.ask('tools/call', { name, arguments: args });
    const result = answer['result'] as { content: { text: string }[]; isError?: boolean };
    const text = result.content[0]?.text ?? '';
    let json: Message = {};
    try {
      json = JSON.parse(text) as Message;
    } catch {
      json = {};
    }
    return { text, error: result.isError === true, json };
  }
}

async function setup(): Promise<{ w: World; board: Awaited<ReturnType<typeof teamBoard>>; mcp: Mcp }> {
  const w = world();
  const board = await teamBoard(w);
  setCompanions(
    w.ctx,
    'omar',
    ['search_issues', 'get_issue', 'board_info', 'comment', 'create_issue', 'update_issue', 'start_work'],
    [{ handle: 'reviewer', displayName: 'Rex', tools: ['get_issue', 'comment'], bot: '' }],
  );
  setGrant(w.ctx, person(OMAR), board.id, 'omar', 'work');
  return { w, board, mcp: new Mcp(w.ctx) };
}

describe('which tools a chat gets', () => {
  test('a companion’s chat lists and calls only its own tools', async () => {
    const { w, board, mcp } = await setup();
    const issue = await createIssue(w.ctx, person(SARA), board, { title: 'Review me' });
    const chat = new Chat(mcp, agentWho('omar', OMAR, 'reviewer'), 't-rex');
    await chat.open();
    expect(await chat.tools()).toEqual(['get_issue', 'comment']);
    const read = await chat.call('get_issue', { issue: 'ENG-1' });
    expect(read.json).toMatchObject({
      identifier: 'ENG-1',
      title: 'Review me',
      url: 'https://hub.example.com/docket/ENG-1',
    });
    const said = await chat.call('comment', { issue: 'ENG-1', body: 'Looks right' });
    expect(said.error).toBe(false);
    const denied = await chat.call('update_issue', { issue: 'ENG-1', title: 'Renamed' });
    expect(denied).toMatchObject({ error: true });
    expect(get(w.ctx, issue.id).title).toBe('Review me');
  });

  test('the agent’s own chats get the owner’s set, and a change shows on the next message', async () => {
    const { w, mcp } = await setup();
    const chat = new Chat(mcp, agentWho('omar', OMAR), 't-own');
    await chat.open();
    expect(await chat.tools()).toEqual([
      'search_issues',
      'get_issue',
      'board_info',
      'create_issue',
      'update_issue',
      'comment',
      'start_work',
    ]);
    setCompanions(w.ctx, 'omar', ['search_issues'], []);
    expect(await chat.tools()).toEqual(['search_issues']);
    const gone = new Chat(mcp, agentWho('omar', OMAR, 'reviewer'), 't-rex');
    await gone.open();
    expect(await gone.tools()).toEqual([]); // a removed companion keeps nothing
  });

  test('an agent that never sent its sets gets the read tools only', async () => {
    const { mcp } = await setup();
    const chat = new Chat(mcp, agentWho('sara', SARA), 't-1');
    await chat.open();
    expect(await chat.tools()).toEqual(['search_issues', 'get_issue', 'board_info']);
  });

  test('merging, archiving, deleting and stopping are never tools', () => {
    const names = catalogue().map((t) => t.name);
    expect(names).toEqual([...TOOLS]);
    for (const name of names) expect(name).not.toMatch(/merge|archive|delete|stop|decide/);
    expect(
      catalogue()
        .filter((t) => !t.writes)
        .map((t) => t.name),
    ).toEqual(['search_issues', 'get_issue', 'board_info']);
  });
});

describe('what the tools do', () => {
  test('they change the board through Docket, under the agent’s name, within its scope', async () => {
    const { w, board, mcp } = await setup();
    const elsewhere = await teamBoard(w, 'OPS'); // sara's, never given to omar's agent
    await createIssue(w.ctx, person(SARA), elsewhere, { title: 'Secret' });
    const chat = new Chat(mcp, agentWho('omar', OMAR), 't-own');
    await chat.open();
    const made = await chat.call('create_issue', { title: 'Write tests', priority: 2, labels: ['qa'] });
    expect(made.json).toMatchObject({ made: 'ENG-1', status: 'Backlog', priority: 2 });
    const changed = await chat.call('update_issue', { issue: 'ENG-1', assignee: 'me', add_labels: ['ci'] });
    expect(changed.json).toMatchObject({ assignee: 'omar', yours: true, labels: ['ci', 'qa'] });
    const found = await chat.call('search_issues', { query: 'tests' });
    expect((found.json['issues'] as { identifier: string }[]).map((i) => i.identifier)).toEqual(['ENG-1']);
    const hidden = await chat.call('get_issue', { issue: 'OPS-1' });
    expect(hidden).toMatchObject({ error: true, text: 'No issue OPS-1 that you can see.' });
    const info = await chat.call('board_info', {});
    expect((info.json['boards'] as { key: string }[]).map((b) => b.key)).toEqual([board.key]);
    const issue = get(w.ctx, findIssue(w.ctx, 'ENG-1')?.id ?? '');
    expect(historyOf(w.ctx, issue.id).some((h) => h.by === 'omar' && h.kind === 'edited')).toBe(true);
  });

  test('start_work on its owner’s issue assigns it to the agent and starts it; again is refused', async () => {
    const { w, board, mcp } = await setup();
    setPipeline(w.ctx, person(SARA), board.id, { repo: 'acme/app' });
    await createIssue(w.ctx, person(OMAR), board, { title: 'Pick me' });
    const chat = new Chat(mcp, agentWho('omar', OMAR), 't-own');
    await chat.open();
    const out = await chat.call('start_work', { issue: 'ENG-1' });
    expect(out.json).toMatchObject({ yours: true, pipeline: 'auto' });
    const working = statusesOf(w.ctx, board.id).find((s) => s.role === 'working');
    const issue = findIssue(w.ctx, 'ENG-1');
    expect(issue?.status).toBe(working?.id ?? '');
    expect(runOf(w.ctx, get(w.ctx, issue?.id ?? ''))?.stage).toBe('queued');
    const again = await chat.call('start_work', { issue: 'ENG-1' });
    expect(again).toMatchObject({ error: true, text: 'An agent is already working on it.' });
  });

  test('start_work on someone else’s words, or on its own proposal, waits for its owner’s OK of the text', async () => {
    const { w, board, mcp } = await setup();
    setPipeline(w.ctx, person(SARA), board.id, { repo: 'acme/app' });
    await createIssue(w.ctx, person(SARA), board, { title: 'Sara’s words' });
    const chat = new Chat(mcp, agentWho('omar', OMAR), 't-own');
    await chat.open();
    await chat.call('start_work', { issue: 'ENG-1' });
    const ready = statusesOf(w.ctx, board.id).find((s) => s.role === 'ready');
    const sarasIssue = get(w.ctx, findIssue(w.ctx, 'ENG-1')?.id ?? '');
    expect(sarasIssue.status).toBe(ready?.id ?? '');
    expect(sarasIssue.start).toMatchObject({ state: 'ask', why: 'Sara wrote it: it runs on this text, as it is now.' });
    expect(w.jobs.calls('startRun')).toHaveLength(0);
    await chat.call('create_issue', { title: 'My own idea' });
    await chat.call('start_work', { issue: 'ENG-2' });
    expect(get(w.ctx, findIssue(w.ctx, 'ENG-2')?.id ?? '').start).toMatchObject({
      state: 'ask',
      why: 'omar wrote it: it runs on this text, as it is now.',
    });
    expect(w.jobs.calls('startRun')).toHaveLength(0);
  });
});
