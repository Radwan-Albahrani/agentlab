// A card a chat is on: `here` takes it with no run and the chat's link, stays quiet, and goes back to not started once
// the chat was deleted, archived or went quiet for a week.
import { describe, expect, test } from 'bun:test';
import { TOOLS, type Tool } from '@agentlab/core/docket-model';
import { Context, Effect } from 'effect';
import { AgentLinkChatsService, AgentLinkService, AgentUnreachable } from '#backend/src/features/agent-link/index.ts';
import { BoardsHomeService, type AgentWho } from '#backend/src/features/boards/index.ts';
import { DocketMcpService, INSTRUCTIONS } from '#backend/src/features/docket-mcp/index.ts';
import { chatUrl, IssuesReadService } from '#backend/src/features/issues/index.ts';
import { setGrant, setPipeline } from '#tests/backend/support/docket/legacy/boards.ts';
import { comment } from '#tests/backend/support/docket/legacy/comments.ts';
import { historyOf, moveIssue } from '#tests/backend/support/docket/legacy/issues.ts';
import { IDRIS, agentWho, linkHandlers, person, teamBoard, world } from '#tests/backend/support/docket/helpers.ts';

type Message = Record<string, unknown>;
interface Said {
  thread: string;
  state: 'live' | 'archived' | 'deleted';
  quietSince: number;
  busy: boolean;
}
const DAY = 86_400_000;
const LINK = chatUrl('env-1', 't-own');
const chatWho = (thread = 't-own', companion?: string): AgentWho => ({
  ...agentWho('idris', IDRIS, companion),
  chat: chatUrl('env-1', thread),
});

async function setup() {
  const w = world();
  const eng = await teamBoard(w);
  const tools: Tool[] = [...TOOLS];
  w.ctx.companions.setCompanions('idris', tools, [{ handle: 'reviewer', displayName: 'Rex', tools, bot: '' }]);
  await setGrant(w.ctx, person(IDRIS), eng.id, 'idris', 'work');
  const made = await w.run(Effect.flatMap(BoardsHomeService, (h) => h.homeOf(IDRIS)));
  const settings = await setPipeline(w.ctx, person(IDRIS), made.id, { repo: 'acme/app', start: 'auto' });
  const home = { ...made, pipeline: settings };
  const mcp = Context.get(w.services, DocketMcpService);
  let id = 0;
  const call = async (name: string, args: Message = {}, who: AgentWho = chatWho(), thread = 't-own') => {
    const rpc = (method: string, params: Message) =>
      Effect.runPromise(mcp.handle(who, thread, { jsonrpc: '2.0', id: ++id, method, params }));
    await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't' } });
    const answer = await rpc('tools/call', { name, arguments: args });
    const result = answer?.['result'] as { content: { text: string }[]; isError?: boolean };
    const text = result.content[0]?.text ?? '';
    const error = result.isError === true;
    return { text, error, json: (error ? {} : JSON.parse(text)) as Message };
  };
  const key = `${home.key}-1`;
  const issue = () => w.ctx.issues.find(key) as NonNullable<ReturnType<typeof w.ctx.issues.find>>;
  const status = () => w.ctx.boards.statuses(home.id).find((s) => s.id === issue().status)?.name;
  const links = () => w.ctx.issues.linksOf([issue().id]).get(issue().id) ?? [];
  const card = () => w.run(Effect.flatMap(IssuesReadService, (r) => r.card(issue(), home, IDRIS)));
  // about an issue: the team board's invite in the setup is not one
  const notices = () => w.jobs.notified.filter((n) => n.issue).length;
  const take = () => call('create_issue', { board: home.key, title: 'Renew the domain', here: true });

  // one sweep, the agent answering about its chats with `said` (none: it can't say)
  const sweep = async (said?: Partial<Said>, meanwhile?: () => Promise<unknown>) => {
    const asked: string[][] = [];
    const chats = async ({ threads }: { threads: string[] }) => {
      asked.push(threads);
      await meanwhile?.();
      if (!said) throw new Error('T3 has no database to read');
      const one: Omit<Said, 'thread'> = { state: 'live', quietSince: w.clock.now, busy: false, ...said };
      return { chats: threads.map((thread) => ({ ...one, thread })) };
    };
    const links = { clientOf: () => Effect.succeed({ chats }) } as unknown as AgentLinkService['Service'];
    await w.run(
      AgentLinkChatsService.make.pipe(
        Effect.provideService(AgentLinkService, links),
        Effect.flatMap((s) => s.sweep),
      ),
    );
    return asked;
  };
  return { w, eng, home, call, key, issue, status, links, card, notices, take, sweep };
}

describe('here: the chat does the card', () => {
  test('a new card is the agent’s, in progress, linked to the chat, with no run and no notice', async () => {
    const { w, take, issue, status, links, card, notices } = await setup();
    const made = await take();
    expect(made.error).toBe(false);
    expect(made.json).toMatchObject({ mine: true, status: 'Working' });
    expect(status()).toBe('Working');
    expect(issue().assignee).toEqual({ kind: 'agent', agent: 'idris' });
    expect(links().map((l) => [l.url, l.title, l.by])).toEqual([[LINK, 'Chat', 'agent:idris']]);
    expect(await card()).toMatchObject({ chat: LINK, stage: null });
    expect(w.jobs.calls('startRun')).toEqual([]);
    expect(notices()).toBe(0);
  });

  test('an existing card in Ready is taken without starting a run, and one chat replaces another', async () => {
    const { w, home, call, status, links, take } = await setup();
    await call('create_issue', { board: home.key, title: 'Renew the domain' });
    const taken = await call('update_issue', { issue: `${home.key}-1`, here: true });
    expect(taken.error).toBe(false);
    expect(status()).toBe('Working');
    await call('update_issue', { issue: `${home.key}-1`, here: true }, chatWho('t-next'), 't-next');
    expect(links().map((l) => l.url)).toEqual([chatUrl('env-1', 't-next')]);
    expect(w.jobs.calls('startRun')).toEqual([]);
    expect((await take()).error).toBe(false);
  });

  test('what its agent does on it tells nobody, Done included', async () => {
    const { home, call, take, notices } = await setup();
    await take();
    await call('create_comment', { issue: `${home.key}-1`, body: 'The registrar answered.' });
    await call('update_issue', { issue: `${home.key}-1`, status: 'Done' });
    expect(notices()).toBe(0);
  });

  test('refused: another board, no chat, a run at work, or a status of its own; nothing is made', async () => {
    const { w, home, call, eng } = await setup();
    const other = await call('create_issue', { board: eng.key, title: 'x', here: true });
    expect(other).toMatchObject({ error: true, text: '`here` is only for your owner’s agents’ board.' });
    const none = await call('create_issue', { board: home.key, title: 'x', here: true }, agentWho('idris', IDRIS));
    expect(none.text).toBe('`here` needs a chat of yours: this call came without one.');
    const both = await call('create_issue', { board: home.key, title: 'x', here: true, status: 'Ready' });
    expect(both.text).toContain('leave them out');
    expect(w.ctx.issues.find(`${home.key}-1`)).toBeUndefined();
    await call('create_issue', { board: home.key, title: 'Fix the flaky test' });
    await call('start_work', { issue: `${home.key}-1` });
    const running = await call('update_issue', { issue: `${home.key}-1`, here: true });
    expect(running.text).toBe('A run is working on it: leave it to the run.');
  });

  test('a companion’s chat takes a card of its owner’s agents’ board, and starts nothing', async () => {
    const { w, home, call, issue } = await setup();
    const who = chatWho('t-rex', 'reviewer');
    const made = await call('create_issue', { board: home.key, title: 'Chase the invoice', here: true }, who, 't-rex');
    expect(made.error).toBe(false);
    expect(issue().assignee).toEqual({ kind: 'agent', agent: 'idris', companion: 'reviewer' });
    expect(w.jobs.calls('startRun')).toEqual([]);
  });

  test('the link’s relay gives the chat from the thread and the agent’s environment', async () => {
    const { home, w, issue, links } = await setup();
    const handlers = linkHandlers(w, 'idris');
    const send = (method: string, params: Message) =>
      handlers.mcp({ thread: 't-9', environment: 'env-1', message: { jsonrpc: '2.0', id: 1, method, params } });
    await send('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't' } });
    await send('tools/call', { name: 'create_issue', arguments: { board: home.key, title: 'x', here: true } });
    expect(issue().assignee).toEqual({ kind: 'agent', agent: 'idris' });
    expect(links().map((l) => l.url)).toEqual([chatUrl('env-1', 't-9')]);
  });

  test('leaving the agents’ board drops the chat’s link', async () => {
    const { w, eng, home, call, take } = await setup();
    await take();
    await call('move_to_board', { issues: [`${home.key}-1`], board: eng.key });
    const moved = w.ctx.issues.find(`${eng.key}-1`);
    expect(w.ctx.issues.linksOf([moved?.id ?? '']).get(moved?.id ?? '')).toBeUndefined();
  });

  test('every chat is told when to file one', () => {
    for (const word of ['here', 'ten minutes', 'to your owner, and to nobody else']) {
      expect(INSTRUCTIONS).toContain(word);
    }
  });
});

describe('the sweep', () => {
  test('a deleted chat: the card goes to Backlog with why, the dead link gone, nothing started or told', async () => {
    const { w, take, sweep, status, links, card, notices, issue } = await setup();
    await take();
    expect(await sweep({ state: 'deleted' })).toEqual([['t-own']]);
    expect(status()).toBe('Backlog');
    expect(links()).toEqual([]);
    expect((await card()).chat).toBe('');
    const history = historyOf(w.ctx, issue().id);
    expect(history.some((h) => h.kind === 'commented' && h.detail.includes('its chat was deleted'))).toBe(true);
    expect(w.jobs.calls('startRun')).toEqual([]);
    expect(notices()).toBe(0);
  });

  test('an archived chat: the same, the comment keeping a way back to it', async () => {
    const { w, take, sweep, status, links, issue } = await setup();
    await take();
    await sweep({ state: 'archived' });
    expect(status()).toBe('Backlog');
    expect(links()).toEqual([]);
    const said = historyOf(w.ctx, issue().id).find((h) => h.kind === 'commented');
    expect(said?.detail).toContain('its chat was archived');
    expect(said?.detail).toContain(LINK);
  });

  test('a week of quiet on the chat and the card puts it back; less, or a busy chat, does not', async () => {
    const { w, take, sweep, status } = await setup();
    await take();
    const then = w.clock.now;
    w.tick(6 * DAY);
    await sweep({ quietSince: then });
    expect(status()).toBe('Working');
    w.tick(2 * DAY);
    await sweep({ quietSince: then, busy: true });
    await sweep({ quietSince: w.clock.now - DAY });
    expect(status()).toBe('Working');
    await sweep({ quietSince: then });
    expect(status()).toBe('Backlog');
  });

  test('a card commented on lately waits, however quiet its chat', async () => {
    const { w, take, sweep, status, issue } = await setup();
    await take();
    const then = w.clock.now;
    w.tick(8 * DAY);
    await comment(w.ctx, person(IDRIS), issue().id, 'Still waiting for their answer.');
    await sweep({ quietSince: then });
    expect(status()).toBe('Working');
  });

  test('what changed while the agent answered is what counts', async () => {
    const { w, take, sweep, status, issue, home } = await setup();
    await take();
    const done = w.ctx.boards.statuses(home.id).find((s) => s.name === 'Done')?.id ?? '';
    await sweep({ state: 'deleted' }, async () => {
      await moveIssue(w.ctx, person(IDRIS), issue().id, done);
    });
    expect(status()).toBe('Done');
  });

  test('a finished card only loses a link that leads nowhere', async () => {
    const { call, home, take, sweep, status, links } = await setup();
    await take();
    await call('update_issue', { issue: `${home.key}-1`, status: 'Done' });
    await sweep({ state: 'archived' });
    expect(links()).toHaveLength(1);
    await sweep({ state: 'deleted' });
    expect(links()).toEqual([]);
    expect(status()).toBe('Done');
  });

  test('an agent that can’t say, or is not linked, changes nothing', async () => {
    const { w, take, sweep, status, links } = await setup();
    await take();
    w.tick(30 * DAY);
    await sweep();
    const unlinked = {
      clientOf: () => Effect.fail(new AgentUnreachable({ message: 'idris is not reachable' })),
    } as unknown as AgentLinkService['Service'];
    await w.run(
      AgentLinkChatsService.make.pipe(
        Effect.provideService(AgentLinkService, unlinked),
        Effect.flatMap((s) => s.sweep),
      ),
    );
    expect(status()).toBe('Working');
    expect(links()).toHaveLength(1);
  });

  test('with no card on a chat, no agent is asked', async () => {
    const { sweep } = await setup();
    expect(await sweep({ state: 'deleted' })).toEqual([]);
  });
});
