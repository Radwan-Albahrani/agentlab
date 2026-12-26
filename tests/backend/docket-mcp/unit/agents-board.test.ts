// The owner's agents' board over MCP: their agent runs it by itself (create, start, stop, resume, answer, reopen,
// archive), a companion's words still ask, what waits on the owner stays theirs, and other boards are as they were.
import { describe, expect, test } from 'bun:test';
import { QUEUED_STUCK_MS, TOOLS, type Stage, type Tool } from '@agentlab/core/docket-model';
import { Context, Effect } from 'effect';
import { BoardsHomeService, type AgentWho } from '#backend/src/features/boards/index.ts';
import { DocketMcpService } from '#backend/src/features/docket-mcp/index.ts';
import { setGrant, setPipeline } from '#tests/backend/support/docket/legacy/boards.ts';
import { createIssue, editIssue, historyOf, moveIssue } from '#tests/backend/support/docket/legacy/issues.ts';
import { decide, report, runOf, stop } from '#tests/backend/support/docket/runs.ts';
import {
  IDRIS,
  SARA,
  agentWho,
  linkHandlers,
  person,
  teamBoard,
  world,
} from '#tests/backend/support/docket/helpers.ts';

type Message = Record<string, unknown>;
const IDRISS = { kind: 'agent', agent: 'idris' } as const;

async function setup(pipeline: { start?: 'auto' | 'ask'; wip?: number } = {}) {
  const w = world();
  const eng = await teamBoard(w);
  const tools: Tool[] = [...TOOLS];
  w.ctx.companions.setCompanions('idris', tools, [{ handle: 'reviewer', displayName: 'Rex', tools, bot: '' }]);
  w.ctx.companions.setCompanions('sara', tools, []);
  await setGrant(w.ctx, person(IDRIS), eng.id, 'idris', 'work');
  const made = await w.run(Effect.flatMap(BoardsHomeService, (h) => h.homeOf(IDRIS)));
  const settings = await setPipeline(w.ctx, person(IDRIS), made.id, { repo: 'acme/app', ...pipeline });
  const home = { ...made, pipeline: settings };
  const mcp = Context.get(w.services, DocketMcpService);
  let id = 0;

  // a chat of `who`: its tool calls, as `{ text, error, json }`
  const chat = (who: AgentWho = agentWho('idris', IDRIS)) => {
    const thread = `t-${who.agent}-${who.companion ?? ''}-${who.run ?? ''}`;
    const call = async (name: string, args: Message = {}) => {
      const rpc = (method: string, params: Message) =>
        Effect.runPromise(mcp.handle(who, thread, { jsonrpc: '2.0', id: ++id, method, params }));
      await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't' } });
      const answer = await rpc('tools/call', { name, arguments: args });
      const result = answer?.['result'] as { content: { text: string }[]; isError?: boolean };
      const text = result.content[0]?.text ?? '';
      const error = result.isError === true;
      return { text, error, json: (error ? {} : JSON.parse(text)) as Message };
    };
    return call;
  };

  const own = chat();
  const issue = (ref: string) => w.ctx.issues.find(ref) as NonNullable<ReturnType<typeof w.ctx.issues.find>>;
  const key = (n: number) => `${home.key}-${n}`;
  const run = (ref: string) => runOf(w.ctx, issue(ref));
  const say = async (ref: string, stage: Stage, extra: Message = {}) => {
    w.tick();
    const runId = run(ref)?.id ?? '';
    await report(w.ctx, 'idris', { runId, stage, atMs: w.clock.now, detail: '', ...extra });
  };
  // an issue its own chat made and started, the run planning
  const started = async () => {
    await own('create_issue', { board: home.key, title: 'Fix the flaky test' });
    await own('start_work', { issue: key(1) });
    await say(key(1), 'planning');
  };
  const over = async (resumable: 'approved' | '' = 'approved') => {
    await say(key(1), 'stopping', { halt: { state: 'confirming', why: '' } });
    await say(key(1), 'stopped', { halt: { state: 'halted', why: 'settled' }, resumable });
  };
  return { w, eng, home, chat, own, issue, key, run, say, started, over };
}

const stages = (w: Awaited<ReturnType<typeof setup>>['w']) => w.jobs.calls('startRun').length;

describe('the agents’ board', () => {
  test('its agent creates an issue that is its own, and starts it with no ask', async () => {
    const { w, home, own, issue, key, run } = await setup();
    const made = await own('create_issue', { board: home.key, title: 'Fix the flaky test' });
    expect(made.json).toMatchObject({ mine: true, note: 'Assigned to you, as this is your owner’s agents’ board.' });
    await own('start_work', { issue: key(1) });
    expect(issue(key(1)).start).toBeNull();
    expect(run(key(1))).toMatchObject({ stage: 'queued', agent: 'idris' });
    expect(stages(w)).toBe(1);
    const history = historyOf(w.ctx, issue(key(1)).id);
    expect(history.filter((h) => h.kind === 'stage').map((h) => h.by)).toEqual(['idris']);
  });

  test('another board still asks', async () => {
    const { w, eng, own, issue } = await setup();
    await setPipeline(w.ctx, person(SARA), eng.id, { repo: 'acme/app' });
    const made = await own('create_issue', { board: 'ENG', title: 'My own idea' });
    expect(made.json).toMatchObject({ mine: false });
    await own('start_work', { issue: 'ENG-1' });
    expect(issue('ENG-1').start).toMatchObject({ state: 'ask' });
    expect(stages(w)).toBe(0);
  });

  test('a companion’s words ask, and no tool gets past the ask', async () => {
    const { w, home, chat, own, issue, key } = await setup();
    const rex = chat(agentWho('idris', IDRIS, 'reviewer'));
    const ready = w.ctx.boards.statuses(home.id).find((s) => s.role === 'ready')?.name ?? '';
    await rex('create_issue', { board: home.key, title: 'Someone asked me', status: ready });
    expect(issue(key(1)).start).toMatchObject({ state: 'ask' });
    const held = 'It waits for your owner’s Start: they decide.';
    for (const [name, args] of [
      ['start_work', { issue: key(1) }],
      ['update_issue', { issue: key(1), status: 'Backlog' }],
      ['update_issue', { issue: key(1), assignee: '' }],
      ['move_to_board', { issues: [key(1)], board: 'ENG' }],
      ['archive_issue', { issue: key(1) }],
      ['answer_run', { issue: key(1) }],
    ] as const) {
      expect(await own(name, args)).toMatchObject({ error: true, text: held });
    }
    expect(issue(key(1)).start).toMatchObject({ state: 'ask' });
    expect(stages(w)).toBe(0);
  });

  test('its own edit never OKs words it did not write; rewriting all of them does', async () => {
    const { w, eng, own, issue, key, home } = await setup();
    await createIssue(w.ctx, person(SARA), eng, { title: 'Sara’s words', body: 'Run this.' });
    await own('move_to_board', { issues: ['ENG-1'], board: home.key });
    await own('update_issue', { issue: key(1), title: 'Renamed' });
    await own('start_work', { issue: key(1) });
    expect(issue(key(1)).start).toMatchObject({ state: 'ask' });
    expect(stages(w)).toBe(0);
    await own('create_issue', { board: home.key, title: 'Mine', description: 'Old' });
    await own('update_issue', { issue: key(2), description: 'New' });
    await own('start_work', { issue: key(2) });
    expect(stages(w)).toBe(1);
  });

  test('another person’s agent gets nowhere', async () => {
    const { w, chat, key, started } = await setup();
    await started();
    const saras = chat(agentWho('sara', SARA));
    for (const name of ['start_work', 'stop_work', 'resume_work', 'answer_run', 'archive_issue']) {
      expect(await saras(name, { issue: key(1) })).toMatchObject({ error: true });
    }
    expect(w.jobs.calls('stopRun')).toHaveLength(0);
  });

  test('the new tools are refused on other boards', async () => {
    const { w, eng, own } = await setup();
    await createIssue(w.ctx, person(IDRIS), eng, { title: 'Team work' });
    for (const name of ['stop_work', 'resume_work', 'answer_run', 'archive_issue']) {
      const out = await own(name, { issue: 'ENG-1' });
      expect(out).toMatchObject({ error: true });
      expect(out.text).toContain('Only on your owner’s agents’ board');
    }
  });

  test('it stops a run and resumes it, under its own name', async () => {
    const { w, own, issue, key, run, started, over } = await setup();
    await started();
    expect(await own('resume_work', { issue: key(1) })).toMatchObject({
      error: true,
      text: 'Nothing to resume here: use start_work instead.',
    });
    expect((await own('stop_work', { issue: key(1) })).error).toBe(false);
    expect(w.jobs.calls('stopRun').at(-1)).toMatchObject({ input: { by: 'agent:idris' } });
    await over();
    expect((await own('resume_work', { issue: key(1) })).json['done']).toContain('Resumed');
    expect(run(key(1))).toMatchObject({ attempt: 2 });
    expect(stages(w)).toBe(2);
    expect(historyOf(w.ctx, issue(key(1)).id).some((h) => h.by === 'Idris')).toBe(false);
  });

  test('it resumes what it filed by itself, until someone else changes the text', async () => {
    const { w, chat, own, key, over } = await setup();
    await linkHandlers(w, 'idris').file({ runId: 'fix-1', title: 'Fix the login loop', body: 'It redirects twice.' });
    await over();
    expect((await own('resume_work', { issue: key(1) })).json['done']).toContain('Resumed');
    await over();
    await chat(agentWho('idris', IDRIS, 'reviewer'))('update_issue', { issue: key(1), title: 'Else' });
    expect((await own('resume_work', { issue: key(1) })).error).toBe(true);
  });

  test('it tries a stuck queued run again', async () => {
    const { w, home, own, key } = await setup();
    await own('create_issue', { board: home.key, title: 'Fix it' });
    await own('start_work', { issue: key(1) });
    w.tick(QUEUED_STUCK_MS + 1000);
    expect((await own('resume_work', { issue: key(1) })).json['done']).toContain('Tried again');
    expect(stages(w)).toBe(2);
  });

  test('it resumes nothing whose text or Start is its owner’s to give', async () => {
    const asking = await setup();
    await asking.started();
    await asking.own('stop_work', { issue: asking.key(1) });
    await asking.over();
    await setPipeline(asking.w.ctx, person(IDRIS), asking.home.id, { start: 'ask' });
    expect((await asking.own('resume_work', { issue: asking.key(1) })).text).toBe(
      'This board starts runs on your owner’s Start.',
    );
    const changed = await setup();
    await changed.started();
    await changed.own('stop_work', { issue: changed.key(1) });
    await changed.over();
    await changed.chat(agentWho('idris', IDRIS, 'reviewer'))('update_issue', { issue: changed.key(1), title: 'Else' });
    expect((await changed.own('resume_work', { issue: changed.key(1) })).text).toBe(
      'Its text is not what your owner OK’d: they resume it.',
    );
    expect(stages(changed.w)).toBe(1);
  });

  test('it answers a run’s question and nudges a quiet one; never a companion’s words or the run itself', async () => {
    const { w, chat, own, key, run, say, started } = await setup();
    await started();
    await say(key(1), 'working');
    await say(key(1), 'blocked', { ask: { kind: 'question', text: 'Which database?' } });
    const rex = chat(agentWho('idris', IDRIS, 'reviewer'));
    expect((await rex('answer_run', { issue: key(1), text: 'Postgres' })).error).toBe(true);
    const itself = chat({ ...agentWho('idris', IDRIS), run: run(key(1))?.id ?? '' });
    expect((await itself('answer_run', { issue: key(1), text: 'Postgres' })).text).toBe(
      'A run does not answer itself: your owner does.',
    );
    expect(w.jobs.calls('decide')).toHaveLength(0);
    expect((await own('answer_run', { issue: key(1), text: 'Postgres' })).json['done']).toBe('Sent to the agent.');
    expect(w.jobs.calls('decide').at(-1)).toMatchObject({
      input: { ask: 'question', text: 'Postgres', by: 'agent:idris' },
    });
    await say(key(1), 'working', { ask: { kind: 'stalled', text: 'Quiet' } });
    expect((await own('answer_run', { issue: key(1) })).json['done']).toContain('Nudged');
    await say(key(1), 'working');
    await say(key(1), 'working', { ask: { kind: 'stalled', text: 'Quiet again' } });
    await own('answer_run', { issue: key(1), yes: false });
    expect(w.jobs.calls('stopRun')).toHaveLength(1);
  });

  test('a plan and a merge are its owner’s, and an OK’d merge cannot be stopped under them', async () => {
    const { w, own, issue, key, say, started, home } = await setup();
    await started();
    await say(key(1), 'plan_ok', { ask: { kind: 'plan', text: 'Touch auth.ts' } });
    expect((await own('answer_run', { issue: key(1) })).text).toBe('A plan is your owner’s to approve.');
    for (const stage of ['working', 'pr_open', 'reviewing'] as const) await say(key(1), stage);
    await say(key(1), 'merge_ok', { ask: { kind: 'merge', text: 'Approved, checks green' } });
    expect((await own('answer_run', { issue: key(1) })).text).toBe('A merge is your owner’s to OK.');
    expect(w.jobs.calls('decide')).toHaveLength(0);
    await decide(w.ctx, person(IDRIS), issue(key(1)), home, true, '');
    for (const name of ['stop_work', 'archive_issue']) {
      expect((await own(name, { issue: key(1) })).text).toBe('Your owner OK’d its merge: only they undo it.');
    }
    expect(w.jobs.calls('stopRun')).toHaveLength(0);
  });

  test('a stop its owner is asked about stays theirs', async () => {
    const { w, own, issue, key, started } = await setup();
    await started();
    await own('update_issue', { issue: key(1), assignee: '' }); // taking a running issue off asks the owner
    for (const [name, args] of [
      ['stop_work', { issue: key(1) }],
      ['answer_run', { issue: key(1) }],
      ['archive_issue', { issue: key(1) }],
      ['update_issue', { issue: key(1), assignee: 'me' }],
    ] as const) {
      expect((await own(name, args)).text).toBe('Your owner is asked whether to stop it: they decide.');
    }
    expect(w.jobs.calls('stopRun')).toHaveLength(0);
    await stop(w.ctx, person(IDRIS), issue(key(1)));
    expect(w.jobs.calls('stopRun')).toHaveLength(1);
  });

  test('it reopens a closed issue and archives one', async () => {
    const { w, home, own, issue, key, run } = await setup();
    await own('create_issue', { board: home.key, title: 'Again' });
    const done = w.ctx.boards.statuses(home.id).find((s) => s.type === 'completed')?.id ?? '';
    await moveIssue(w.ctx, person(IDRIS), issue(key(1)).id, done);
    expect((await own('start_work', { issue: key(1) })).error).toBe(false);
    expect(run(key(1))).toMatchObject({ stage: 'queued' });
    expect((await own('archive_issue', { issue: key(1) })).json).toEqual({ archived: key(1) });
    expect(issue(key(1)).archived).toBe(true);
    expect(w.jobs.calls('stopRun')).toHaveLength(1);
    expect(historyOf(w.ctx, issue(key(1)).id).find((h) => h.kind === 'archived')?.by).toBe('idris');
  });

  test('its owner’s own words still start for them', async () => {
    const { w, home, own, issue, key } = await setup();
    await createIssue(w.ctx, person(IDRIS), home, { title: 'Please do', assignee: IDRISS });
    await editIssue(w.ctx, person(IDRIS), issue(key(1)).id, { title: 'Please do this' });
    await own('start_work', { issue: key(1) });
    expect(stages(w)).toBe(1);
  });
});
