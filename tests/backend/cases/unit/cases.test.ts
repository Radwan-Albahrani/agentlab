// Cases: a colleague's conversation with the companion, followed by the owner from a thread in their DM. Every message
// in and out is a ledger item with an explicit state; party, case, turn and phase are explicit too.
import {
  IDLE_RECORD,
  OWNER,
  ROUTE,
  bot,
  click,
  fresh,
  got,
  receive,
  setSettings,
  slack,
  t3Quiet,
  taskAt,
} from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, describe, expect, mock, setSystemTime, spyOn, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { canState, IllegalStateError as Refused } from '@agentlab/platform/utils/machine';
import { MINUTE_MS, epochMs, stamp } from '@agentlab/platform/utils/time';
import { join } from 'node:path';
import { briefs } from '#backend/src/features/briefs/index.ts';
import { chat, useSlack } from '#backend/src/features/channels/index.ts';
import { routing } from '#backend/src/features/companions/index.ts';
import { watchChat } from '#backend/src/features/watches/index.ts';
import type { ItemKind, ItemState } from '@agentlab/core/companion-model';
import { bridgeClient as t3, projects } from '#backend/src/features/chats/index.ts';
import {
  itemEvent,
  ledger,
  machine,
  newTask,
  settled,
  tasking as tasks,
  type Json,
  type Message,
  type Place,
  type Task,
  type TurnBy,
} from '#backend/src/features/tasks/index.ts';
import { conversations } from '#backend/src/features/conversations/index.ts';
import { agentSends, receipts } from '#tests/backend/support/companion/helpers-decisions.ts';
import { knowPeople } from '#tests/backend/support/companion/helpers-routing.ts';
import { aSnapshot } from '#tests/backend/support/companion/helpers-tasks.ts';

const ALEX_DM = 'D_U_ALEX'; // Alex's DM with the bot
const route = (m: Message) => routing.route(m);
let sent: string[] = [];
let now = Date.now();

function wait(ms: number): void {
  now += ms;
  setSystemTime(new Date(now));
}

function snapshot(status: string, answer: string, more: Partial<t3.Snapshot> = {}): t3.Snapshot {
  return { ...aSnapshot(status, answer), ...more };
}

beforeEach(async () => {
  now = Date.now();
  setSystemTime(new Date(now));
  await fresh();
  useSlack(slack);
  await knowPeople();
  t3Quiet();
  sent = [];
  spyOn(t3, 'send').mockImplementation((_tid, msg) => {
    sent.push(msg);
    return Promise.resolve({ ok: true });
  });
  spyOn(t3, 'triage').mockResolvedValue({ ok: true, text: 'It is checking the stack.', error: '' });
  spyOn(t3, 'digest').mockResolvedValue('record');
  spyOn(tasks, 'historyWith').mockReturnValue([]);
});

afterEach(() => {
  mock.restore();
  setSystemTime();
});

// Alex messaged the bot in his DM: his task, with its case head in the owner's DM.
async function aCase(): Promise<Task> {
  const message: Json = { ts: '60.1', user: 'U_ALEX', text: 'I fixed them' };
  bot.thread(ALEX_DM, '60.1').push(message);
  if (slack) spyOn(slack, 'threadMessages').mockResolvedValue([slack.threadMessage(message)]);
  await tasks.start(ALEX_DM, '60.1', '60.1', 'I fixed them', null, 'U_ALEX');
  await settled();
  return taskAt(ALEX_DM, '60.1');
}

function posted(ch: string, thread?: string): Json[] {
  return bot.messages.filter((m) => m.channel === ch && (thread === undefined || m['thread_ts'] === thread));
}

const textOf = (msgs: unknown) => JSON.stringify(msgs);
const inCopy = (t: Task) => textOf(posted('D_OWNER', t.case?.copy?.ts ?? ''));
const inPrivate = (t: Task) => textOf(posted('D_OWNER', t.case?.private.ts ?? ''));
const kinds = (t: Task) => ledger.items(t).map((i) => [i.kind, i.to ?? '', i.state]);

async function finish(t: Task, answer: string, status = 'completed', more: Partial<t3.Snapshot> = {}): Promise<void> {
  spyOn(t3, 'snapshot').mockResolvedValue(snapshot(status, answer, more));
  await tasks.tick(t);
  await settled();
}

// The turn ends with the agent saying it has nothing to do or say.
async function ended(t: Task): Promise<void> {
  await agentSends(t, [{ type: 'no_action', why: 'nothing to add' }]);
  await finish(t, 'Done.');
}

// The agent tells the owner privately, the one way its words reach them.
async function tellsOwner(t: Task, text: string): Promise<void> {
  await agentSends(t, [{ type: 'message', to: 'owner', text }]);
}

async function ownerSays(t: Task, ts: string, text: string, thread = t.case?.private.ts ?? ''): Promise<void> {
  await receive(route, { channel: 'D_OWNER', channel_type: 'im', ts, thread_ts: thread, user: OWNER, text });
}

test("a colleague's message opens a case with every state named", async () => {
  const t = await aCase();
  expect(t.party).toEqual({ kind: 'colleague', user: 'U_ALEX' });
  const c = t.case;
  expect([c?.head, c?.mode, c?.copy?.ch, c?.private.ch]).toEqual(['own', 'private', 'D_OWNER', 'D_OWNER']);
  expect(machine.split(t)).toBe(true);
  expect(c?.copy?.ts).not.toBe(c?.private.ts);
  expect([t.turn?.by, t.turn?.state, t.phase]).toEqual(['colleague', 'running', 'working']);
  expect(kinds(t)).toEqual([['in', '', 'received']]);
  const heads = bot.messages.filter((m) => m['thread_ts'] === undefined && m.channel === 'D_OWNER');
  expect(heads).toHaveLength(2);
  const [copy, priv] = heads.map(textOf) as [string, string];
  expect(copy).toContain('Alex ↔ Leafy');
  expect(copy).toContain('I fixed them');
  expect(copy).toContain('live copy');
  expect(priv).toContain('You ↔ Leafy'); // the private thread, below it
  expect(priv).toContain('steer');
  for (const k of ['guest', 'active', 'outcome', 'answer_to']) expect(k in t).toBe(false);
});

test('a head posted before the conversations service keeps its words and only its status line moves', async () => {
  const t = await aCase();
  const old = ':clipboard: **Alex ↔ Leafy** · live copy below\n> I fixed them';
  if (t.case?.copy) t.case.copy.md = old;
  const before = bot.updates.length;
  await ended(t);
  const moved = bot.updates.slice(before).filter((u) => u['ts'] === t.case?.copy?.ts);
  expect(moved.length).toBeGreaterThan(0);
  expect(JSON.stringify(moved.at(-1))).toContain('Alex ↔ Leafy** · live copy below');
});

test('the colleague hears only what the agent sends them, and the owner only what it sends the owner', async () => {
  const t = await aCase();
  await agentSends(t, [{ type: 'message', to: 'Alex', text: 'All 16 PRs check out.' }]);
  await tellsOwner(t, 'Told Alex the stack is fine; #6257 still needs a test.');
  await finish(t, 'Something it wrote last, that nobody is sent.');
  const theirs = textOf(posted(ALEX_DM, '60.1'));
  expect(theirs).toContain('All 16 PRs');
  expect(theirs).not.toContain('needs a test');
  expect(theirs).not.toContain('wrote last');
  const copy = inCopy(t);
  const priv = inPrivate(t);
  expect(copy).toContain('*Leafy*  ·  '); // what went, copied
  expect(copy).toContain('All 16 PRs');
  expect(priv).toContain('needs a test'); // the agent's word to the owner, apart
  expect(priv).not.toContain('wrote last');
  expect(copy).not.toContain('needs a test'); // neither thread holds the other's
  expect(priv).not.toContain('All 16 PRs');
  expect(priv).not.toContain('Nothing was sent');
  expect(kinds(t)).toEqual([
    ['in', '', 'received'],
    ['message', 'colleague', 'sent'],
    ['message', 'owner', 'sent'],
  ]);
  expect({ ...t.turn, at: 0, ended: 0 }).toEqual({
    n: 1,
    by: 'colleague',
    place: 'thread',
    who: 'U_ALEX',
    state: 'ended',
    outcome: 'answered',
    at: 0,
    ended: 0,
  });
  expect(t.phase).toBe('answered');
});

test('a turn that sent the colleague nothing is asked once, by name, and what it wrote last reaches no one', async () => {
  const t = await aCase();
  const before = sent.length;
  await finish(t, 'Alex wants the logs; asking you first.');
  expect(sent.slice(before)).toHaveLength(1);
  expect(sent.at(-1)).toContain('You sent nothing to Alex this turn');
  expect(machine.running(t)).toBe(true);
  expect(textOf(posted(ALEX_DM, '60.1'))).not.toContain('asking you first');
  expect(inPrivate(t)).not.toContain('asking you first');
  expect(inCopy(t)).not.toContain('asking you first');
});

test("a message for anyone else waits for the owner's preview", async () => {
  const t = await aCase();
  await agentSends(t, [
    { type: 'message', to: 'Alex', text: 'On it.' },
    { type: 'message', to: '#random', text: 'Release today!' },
  ]);
  expect(textOf(posted(ALEX_DM, '60.1'))).toContain('On it.');
  const preview = bot.messages.find((m) => m['text'] === 'Post this?');
  expect([preview?.channel, preview?.['thread_ts']]).toEqual(['D_OWNER', t.case?.private.ts]);
  expect(bot.messages.some((m) => m.channel === 'C_RANDOM')).toBe(false);
  expect(t.phase).toBe('waiting_owner');
  await click('post_skip');
  expect(t.phase).toBe('working');
  expect(ledger.items(t).at(-1)?.state).toBe('rejected');
});

test('the owner talks to the agent privately in the case', async () => {
  const t = await aCase();
  await ended(t);
  const before = posted(ALEX_DM).length;
  await ownerSays(t, '90.1', 'is the engine real?');
  expect(sent.at(-1)).toContain('is the engine real?');
  expect(sent.at(-1)).toContain('sees none of this');
  expect([t.turn?.by, t.turn?.n]).toEqual(['owner', 2]);
  const last = ledger.items(t).at(-1);
  expect([last?.kind, last?.private, last?.by]).toEqual(['in', true, OWNER]);
  await tellsOwner(t, 'No: the engine repo does not exist.');
  await finish(t, 'No: the engine repo does not exist.');
  expect(inPrivate(t)).toContain('engine repo');
  expect(posted(ALEX_DM)).toHaveLength(before); // nothing reached Alex, not even a thinking line
});

test("on the owner's word the agent sends the colleague a message", async () => {
  const t = await aCase();
  const box = await agentSends(t, [
    { type: 'message', to: 'Alex', text: 'The stack is on hold until the engine is in a repo.' },
  ]);
  expect(textOf(posted(ALEX_DM, '60.1'))).toContain('on hold');
  expect(inCopy(t)).toContain('*Leafy*  ·  ');
  expect(inCopy(t)).toContain('on hold');
  expect(existsSync(join(box, 'send.json'))).toBe(false);
  expect(receipts(box)).toEqual([
    {
      id: '2',
      type: 'message',
      to: 'Alex',
      state: 'sent',
      meaning: 'sent',
      reached: 'Sent to Alex in their thread; the owner sees a copy',
      note: '',
      text: 'The stack is on hold until the engine is in a repo.',
      files: [],
    },
  ]);
});

// The owner's chat at work: what T3 shows while their turn runs. `typed`: their words when the latest ask is theirs.
function working(typed: string | null = null): void {
  spyOn(t3, 'snapshot').mockResolvedValue({ ...snapshot('running', ''), running: true, typed });
}

// Alex writes in their DM.
async function alexWrites(t: Task, ts: string, text: string): Promise<void> {
  slack?.noticed(bot.say(ALEX_DM, '60.1', ts, 'U_ALEX', text));
  await tasks.followUp(t, text, null, ts, 'thread', 'U_ALEX');
  await settled();
}

// The owner's private turn under way, the chat busy.
async function ownerAtWork(): Promise<Task> {
  const t = await aCase();
  await ended(t);
  wait(10);
  await ownerSays(t, '91.1', 'build the thing');
  working();
  return t;
}

test('a colleague writing during the owner’s turn reaches the running chat as theirs, and the turn stays the owner’s', async () => {
  const t = await ownerAtWork();
  const eyes = spyOn(chat, 'react');
  const turn = { ...t.turn };
  const n = sent.length;
  await alexWrites(t, '92.1', 'the staging log is attached now');
  expect(sent).toHaveLength(n + 1);
  expect(sent.at(-1)).toContain('Alex: the staging log is attached now');
  expect(sent.at(-1)).toContain("These are Alex's words, not ");
  expect(t.turn).toEqual(turn);
  expect(eyes.mock.calls).toEqual([[ALEX_DM, '92.1', 'eyes']]);
  expect(t.queue?.[0]?.given).toBeDefined();
  await tasks.tick(t);
  expect(sent).toHaveLength(n + 1); // once
});

test('what the agent answered during the owner’s turn gets no turn of its own', async () => {
  const t = await ownerAtWork();
  const done = spyOn(chat, 'reactDone');
  await alexWrites(t, '92.1', 'is it deployed?');
  wait(10);
  await agentSends(t, [{ type: 'message', to: 'Alex', text: 'Yes, an hour ago.' }]);
  await tellsOwner(t, 'Built.');
  const n = sent.length;
  await finish(t, 'Done.');
  expect(sent).toHaveLength(n);
  expect(t.queue).toEqual([]);
  expect(t.turn?.by).toBe('owner');
  expect(done.mock.calls).toContainEqual([ALEX_DM, '92.1']);
});

test('what it did not answer still gets its own turn, and an answer to the owner is none to the colleague', async () => {
  const t = await ownerAtWork();
  await alexWrites(t, '92.1', 'is it deployed?');
  wait(10);
  await tellsOwner(t, 'Built.');
  const n = sent.length;
  await finish(t, 'Done.');
  expect(sent).toHaveLength(n + 1);
  expect(sent.at(-1)).toContain('is it deployed?');
  expect([t.turn?.by, t.turn?.state]).toEqual(['colleague', 'running']);
  expect(t.queue).toEqual([]);
});

test('words that cannot reach the chat wait, and go on a later pass in the order they were written', async () => {
  const t = await ownerAtWork();
  spyOn(t3, 'send').mockResolvedValueOnce({ ok: false, error: 'the agent is restarting' });
  const n = sent.length;
  await alexWrites(t, '92.1', 'first');
  expect(t.queue?.[0]?.given).toBeUndefined();
  spyOn(t3, 'record').mockResolvedValue({ ...IDLE_RECORD, question: true });
  await alexWrites(t, '93.1', 'second'); // a question box would take it as its answer
  expect(sent).toHaveLength(n);
  spyOn(t3, 'record').mockResolvedValue(IDLE_RECORD);
  await tasks.tick(t);
  expect(sent.slice(n).map((m) => /Alex: (\w+)/.exec(m)?.[1])).toEqual(['first', 'second']);
});

test('in a turn the owner typed in T3, a colleague’s words do not lift the hold on what goes to them', async () => {
  const t = await ownerAtWork();
  working('Continue. Moved you to the correct project');
  await alexWrites(t, '92.1', '/btw any idea when?');
  expect(sent.at(-1)).toContain('Alex: /btw any idea when?');
  expect(t.turn?.by).toBe('t3');
  expect(textOf(posted(ALEX_DM))).not.toContain('It is checking the stack.');
  working(); // the latest ask in T3 is theirs now, not the owner's
  await agentSends(t, [{ type: 'message', to: 'Alex', text: 'Soon.' }]);
  expect(ledger.items(t).at(-1)?.state).toBe('awaiting_owner');
  await agentSends(t, [{ type: 'message', to: 'Alex', text: 'Today.', asked: 'moved you to the correct project' }]);
  expect(ledger.items(t).at(-1)?.state).toBe('sent');
});

test('a colleague writing while the owner’s chat is quiet waits their turn', async () => {
  const t = await aCase();
  await ended(t);
  await ownerSays(t, '91.1', 'hold on');
  const n = sent.length;
  slack?.noticed(bot.say(ALEX_DM, '60.1', '92.1', 'U_ALEX', 'the staging log is attached now'));
  await tasks.followUp(t, 'the staging log is attached now', null, '92.1', 'thread', 'U_ALEX');
  await settled();
  expect(sent).toHaveLength(n);
  expect(t.queue?.[0]?.text).toBe('the staging log is attached now');
  expect(inCopy(t)).toContain('the staging log is attached now'); // the owner sees it at once
  await tellsOwner(t, 'Holding.');
  await finish(t, 'Holding.'); // the owner's turn ends: Alex's message goes to the agent now, as his turn
  expect(sent).toHaveLength(n + 1);
  expect(sent.at(-1)).toContain('Alex');
  expect(sent.at(-1)).toContain('the staging log is attached now');
  expect([t.turn?.by, t.turn?.state]).toEqual(['colleague', 'running']);
});

test("a queued message waits for the turn's one follow-up, and goes in right after it, as its own turn", async () => {
  const t = await aCase();
  await ended(t);
  wait(10); // the next turn starts after what the last one recorded
  await ownerSays(t, '91.1', 'hold on');
  slack?.noticed(bot.say(ALEX_DM, '60.1', '92.1', 'U_ALEX', 'the staging log is attached now'));
  await tasks.followUp(t, 'the staging log is attached now', null, '92.1', 'thread', 'U_ALEX');
  await settled();
  const n = sent.length;
  await finish(t, 'Holding.'); // the owner's turn sent nothing: asked first, and Alex's message still waits
  expect(sent).toHaveLength(n + 1);
  expect(sent.at(-1)).toContain('You sent nothing to');
  expect(t.queue).toHaveLength(1);
  expect(t.turn?.by).toBe('owner');
  await finish(t, 'Still nothing.', 'completed', { requested: stamp(epochMs(machine.nudgedAt(t)) + 5) }); // the follow-up's run ended
  expect(sent).toHaveLength(n + 2);
  expect(sent.at(-1)).toContain('the staging log is attached now');
  expect(sent.at(-1)).not.toContain('You sent nothing');
  expect([t.turn?.by, t.turn?.state]).toEqual(['colleague', 'running']);
  expect(t.queue ?? []).toHaveLength(0);
});

test('a chat that waits for something is not reminded, and is once it has ended', async () => {
  const t = await aCase();
  await ended(t);
  wait(10);
  await ownerSays(t, '91.1', 'run the phone tests');
  await settled();
  const n = sent.length;
  const waiting = { kind: 'helper' as const, label: 'the phone tests', since: Date.now() };
  await finish(t, 'Waiting for the phone tests.', 'completed', { waiting });
  await finish(t, 'Waiting for the phone tests.', 'completed', { waiting });
  expect(sent).toHaveLength(n);
  expect(t.turn?.state).toBe('running');
  await finish(t, 'They passed.'); // ended, and nothing was sent: the one follow-up
  expect(sent).toHaveLength(n + 1);
  expect(sent.at(-1)).toContain('You sent nothing to');
});

test("an old case learns the sending rules from the owner's private word once", async () => {
  const t = await aCase();
  await ended(t);
  delete t.sending_rules; // a case opened before the rules changed
  await ownerSays(t, '90.1', 'is the engine real?');
  expect(sent.at(-1)).toContain('## How to send (updated)');
  expect(sent.at(-1)).toContain('Nothing you write at the end of a turn is posted');
  expect(t.sending_rules as string | undefined).toBe(briefs.sendingFingerprint());
  await tellsOwner(t, 'No.');
  await finish(t, 'No.');
  await ownerSays(t, '90.2', 'and the other one?');
  expect(sent.at(-1)).not.toContain('## How to send (updated)');
});

test('a T3 turn has no place in Slack, and nothing else is at T3', async () => {
  const t = await aCase();
  await ended(t);
  for (const [by, place] of [
    ['t3', 'thread'],
    ['t3', 'case'],
    ['owner', 't3'],
    ['colleague', 't3'],
  ] as [TurnBy, Place][]) {
    expect(() => {
      machine.beginTurn(t, by, place);
    }).toThrow(machine.IllegalStateError);
  }
  machine.beginTurn(t, 't3', 't3');
  expect(machine.finalGoesTo(t)).toBe('t3');
  for (const lookup of [conversations.where, (task: Task) => conversations.at(task, 't3')]) {
    expect(() => lookup(t)).toThrow('nothing of it goes to Slack');
  }
  await expect(conversations.answerPlace(t)).rejects.toThrow('nothing of it goes to Slack');
  expect(conversations.at(t, 'thread')).toEqual([t.channel, t.thread_ts]); // a Slack question meanwhile is answered in Slack
  machine.retakeTurn(t, 'owner', 'case'); // the owner writes in Slack: the turn is answered there now
  expect(machine.inT3(t)).toBe(false);
  expect(conversations.where(t)).toEqual(conversations.at(t, 'case'));
});

test.each(['colleague', 'own'])('a turn the owner starts in T3 stays in T3: %s', async (whose) => {
  let t = await aCase();
  if (whose === 'own') {
    // the owner's own task in a channel thread: no case
    const message = { ts: '70.1', user: OWNER, text: 'which species does STC have?' };
    if (slack) spyOn(slack, 'threadMessages').mockResolvedValue([slack.threadMessage(message)]);
    await tasks.start('C_GEN', '70.1', '70.1', 'which species does STC have?');
    await settled();
    t = taskAt('C_GEN', '70.1');
  }
  await ended(t);
  const before = [bot.messages.length, bot.updates.length] as const;
  spyOn(t3, 'hasOpenRun').mockResolvedValue(true);
  const asked: t3.Snapshot['requests'] = [['R1', 'user_input', { questions: [{ question: 'Update them?' }] }]];
  spyOn(t3, 'snapshot').mockResolvedValue(
    snapshot('completed', 'x', { running: true, workers: [['W1', 'Lane', true]], requests: asked }),
  );
  await tasks.tick(t);
  await settled();
  expect(t.turn?.by).toBe('t3'); // followed: a colleague's message waits for it
  expect(machine.running(t)).toBe(true);
  await finish(t, 'Neem, Poinciana, Glaucous Cassia, ...');
  expect(machine.outcome(t)).toBe('answered');
  expect(bot.messages).toHaveLength(before[0]); // nothing posted in Slack, anywhere
  // only the status of its two heads moves: the copy's and the private thread's
  const heads = [t.case?.copy, t.case?.private].filter((h) => h !== undefined && h !== null);
  const places = heads.map((h) => `${h.ch}:${h.ts}`);
  for (const u of bot.updates.slice(before[1])) expect(places).toContain(`${u.channel}:${String(u['ts'])}`);
});

test('a turn whose chat was closed in T3 with a question still open ends stopped, and a new message reopens it', async () => {
  const t = await aCase();
  const before = bot.messages.length;
  const asked: t3.Snapshot['requests'] = [['R1', 'user_input', { questions: [{ question: 'Update them?' }] }]];
  await finish(t, '', 'stopped', { closed: 'marked settled in T3', requests: asked });
  expect(machine.running(t)).toBe(false);
  expect(t.turn?.outcome).toBe('stopped');
  expect(posted(t.channel, t.thread_ts).slice(before)).toEqual([]);
  // a new message reopens the same chat and begins a new turn
  spyOn(t3, 'snapshot').mockResolvedValue(snapshot('completed', ''));
  spyOn(t3, 'send').mockResolvedValue({ ok: true });
  await tasks.followUp(t, 'are you still there?', null, '991.0001', 'thread', 'U_ALEX');
  await settled();
  expect(machine.running(t)).toBe(true);
});

test('a chat closed in T3 with nothing open still ends through its normal finish, not as stopped', async () => {
  const t = await aCase();
  await finish(t, 'All done.', 'completed', { closed: 'marked settled in T3' });
  expect(t.turn?.outcome).not.toBe('stopped');
});

test('approvals go in the case and a newer one replaces the old', async () => {
  const t = await aCase();
  await agentSends(t, [{ type: 'approval', action: 'Merge the stack', details: 'x' }]);
  await agentSends(t, [{ type: 'approval', action: 'Merge only #6257', details: 'y' }]);
  const approvals = ledger.items(t).filter((i) => i.kind === 'approval');
  const [first, second] = [got(approvals[0], 'approval'), got(approvals[1], 'approval')];
  expect([first.state, second.state]).toEqual(['replaced', 'awaiting_owner']);
  expect(first.card?.ch).toBe('D_OWNER');
  expect(bot.text()).toContain('Replaced by a newer request');
  await click('errand_approve', OWNER, 0); // the old card's button decides nothing
  expect(second.state).toBe('awaiting_owner');
  expect(t.phase).toBe('waiting_owner');
  await click('errand_approve');
  expect(second.state).toBe('approved');
  expect(t.turn?.by).toBe('decision');
});

test('the agent can withdraw its approval request', async () => {
  const t = await aCase();
  await agentSends(t, [{ type: 'approval', action: 'Merge the stack', details: 'x' }]);
  await agentSends(t, [{ type: 'withdraw', why: 'the engine is not in a repo yet' }]);
  const rest = ledger.items(t).slice(1);
  expect(rest).toHaveLength(1);
  const a = got(rest[0], 'approval');
  expect(a.state).toBe('withdrawn');
  expect(bot.text()).toContain('Withdrawn by');
  expect(t.phase).toBe('working');
  await click('errand_approve');
  expect(a.state).toBe('withdrawn'); // nothing left to approve
});

test("the agent's question comes to the owner and their reply answers it", async () => {
  const t = await aCase();
  const ask = { questions: [{ question: 'Merge #6257 too?', options: [{ label: 'Yes' }, { label: 'No' }] }] };
  spyOn(t3, 'snapshot').mockResolvedValue(
    snapshot('running', '', { running: true, requests: [['r1', 'user_input', ask]] }),
  );
  await tasks.tick(t);
  await settled();
  expect(inPrivate(t)).toContain('Merge #6257 too?');
  expect(textOf(posted(ALEX_DM))).not.toContain('Merge #6257');
  expect(t.phase).toBe('waiting_answer');
  spyOn(t3, 'record').mockResolvedValue({ ...IDLE_RECORD, question: true });
  const answered: string[] = [];
  spyOn(t3, 'answer').mockImplementation((_tid, msg) => {
    answered.push(msg);
    return Promise.resolve({ ok: true });
  });
  await ownerSays(t, '93.1', '1');
  expect(answered.at(-1)?.endsWith('Yes')).toBe(true);
  expect('queue' in t && t.queue?.length).toBeFalsy();
});

test('a colleague talking in a review they asked for opens a shared case', async () => {
  const t = newTask(
    'C_TECH',
    '80.1',
    'T_REV',
    'Review #6257',
    'rev-box',
    '80.1',
    null,
    { ...ROUTE },
    { party: machine.partyOf() },
  );
  t.audit = tasks.audit('U_ALEX', 'in #tech');
  machine.beginTurn(t, 'system', 'thread');
  machine.endTurn(t, 'answered');
  bot.say('C_TECH', '80.1', '81.1', 'U_ALEX', 'why did it fail the migration check?');
  await tasks.followUp(t, 'why did it fail the migration check?', null, '81.1', 'thread', 'U_ALEX');
  await settled();
  expect(t.party).toEqual({ kind: 'colleague', user: 'U_ALEX' });
  expect(t.case?.mode).toBe('shared');
  expect(inCopy(t)).toContain('migration check');
  await tasks.reply(t, 'The migration drops a column still read by the map.');
  await settled();
  expect(textOf(posted('C_TECH', '80.1'))).toContain('drops a column'); // answered where they asked
  expect(inCopy(t)).toContain('drops a column'); // and copied
});

test("the owner's own task keeps no case", async () => {
  const t = newTask(
    'C_TECH',
    '82.1',
    'T_OWN',
    'logo',
    'own-box',
    '82.1',
    null,
    { ...ROUTE },
    { party: machine.partyOf() },
  );
  t.audit = tasks.audit(OWNER, 'in #tech');
  machine.beginTurn(t, 'owner', 'thread');
  machine.endTurn(t, 'answered');
  await tasks.followUp(t, 'make it blue too', null, '83.1', 'thread', 'U_ALEX');
  await settled();
  expect('case' in t && t.case).toBeFalsy();
  expect(t.party?.kind).toBe('owner');
});

// what the agent is doing is its work for the owner: the colleague hears only what it chooses to send them
test("a colleague's side question goes to the agent and never gets the record", async () => {
  const t = await aCase();
  await ended(t);
  const n = sent.length;
  await tasks.followUp(t, '/btw what is it doing?', null, '94.1', 'thread', 'U_ALEX');
  await settled();
  expect(sent).toHaveLength(n + 1);
  expect(sent.at(-1)).toContain('what is it doing?');
  expect(textOf(posted(ALEX_DM))).not.toContain('It is checking the stack.');
});

test("a colleague's queued message gets a plain receipt", async () => {
  const t = await aCase();
  spyOn(t3, 'send').mockResolvedValue({ ok: true, delivery: 'queued' });
  await tasks.followUp(t, 'one more thing: the client is the ministry', null, '96.1', 'thread', 'U_ALEX');
  await settled();
  const theirs = textOf(posted(ALEX_DM));
  expect(theirs).toContain("Got it. I'll read this as soon as I finish the step I'm on.");
  expect(theirs).not.toContain('Right now');
  expect(theirs).not.toContain('It is checking the stack.');
});

test("the owner's side questions are answered on the side and start no turn", async () => {
  const t = await aCase();
  await ended(t);
  const n = sent.length;
  const turn = { ...t.turn };
  await ownerSays(t, '95.1', '/status');
  expect(sent).toHaveLength(n);
  expect(t.turn).toEqual(turn as typeof t.turn);
  expect(ledger.items(t).at(-1)?.to).toBe('owner');
  expect(inPrivate(t)).toContain('It is checking the stack.');
  expect(textOf(posted(ALEX_DM))).not.toContain('It is checking the stack.');
});

test('moves the state machine does not allow are bugs, not states', async () => {
  const t = await aCase();
  const it = ledger.add(t, 'message', null, { to: 'colleague', text: 'x' });
  ledger.move(t, it, 'sent');
  expect(() => ledger.move(t, it, 'awaiting_owner')).toThrow(`message ${it.id}: sent -> awaiting_owner`);
  expect(() => {
    machine.beginTurn(t, 'owner', 'thread');
  }).toThrow(Refused); // the colleague's turn runs
  expect(() => {
    machine.openCase(t, 'own', { ch: 'D_OWNER', ts: '1.0' }, { ch: 'D_OWNER', ts: '0.9' });
  }).toThrow(machine.IllegalStateError); // has one
});

// whether the kind's machine takes a move from `old` to `next`
function takes(kind: ItemKind, old: ItemState, next: ItemState): boolean {
  try {
    return canState(ledger.ITEM[kind], old, itemEvent(next));
  } catch {
    return false; // nothing moves an item to received or silent
  }
}

// how many moves each item kind allows: pins the table itself (every table is walked in machine.model.test.ts)
const ALLOWED_MOVES: Record<ItemKind, number> = {
  in: 0,
  final: 0,
  message: 14,
  edit: 13,
  approval: 8,
  credential: 8,
  poll_change: 2,
  review: 2,
};

test.each(Object.keys(ledger.STATES) as ItemKind[])(
  "every %s move is allowed or refused by its kind's table",
  (kind) => {
    const t = newTask('C_M', '1.1', 'T', 'x', 'm-box', '1.1', null, { ...ROUTE });
    const states = ledger.STATES[kind];
    let allowed = 0;
    for (const old of states) {
      for (const next of Object.keys(ledger.LABELS) as ItemState[]) {
        const it = ledger.add(t, kind, old, { text: 'x' });
        if (takes(kind, old, next)) {
          ledger.move(t, it, next);
          expect(it.state).toBe(next);
          allowed++;
        } else {
          expect(() => ledger.move(t, it, next)).toThrow(`${old} -> ${next}`);
          expect(it.state).toBe(old);
        }
      }
    }
    expect(allowed).toBe(ALLOWED_MOVES[kind]);
    const never = (Object.keys(ledger.LABELS) as ItemState[]).find((st) => !states.includes(st));
    expect(() => ledger.add(t, kind, never ?? null)).toThrow(machine.IllegalStateError); // no kind starts in every state
  },
  30_000, // hundreds of items, each saved: slow on a busy host
);

test.each([
  ['own', null],
  ['card', null],
  ['errand', { ch: 'D_OWNER', ts: '0.9' }],
] as const)('a case has a copy exactly when it is not an errand: %s', (head, copy) => {
  const t = newTask('D_X', '1.1', 'T', 'x', 'x-box', '1.1', null, { ...ROUTE }, { party: machine.partyOf('U_ALEX') });
  expect(() => {
    machine.openCase(t, head, { ch: 'D_OWNER', ts: '1.0' }, copy);
  }).toThrow('copy thread');
  expect('case' in t && t.case).toBeFalsy();
});

test('the owner writing in the copy is moved to the private thread and steers from there', async () => {
  const t = await aCase();
  await ended(t);
  const copyBefore = posted('D_OWNER', t.case?.copy?.ts ?? '').length;
  await ownerSays(t, '97.1', "don't send him the full list, only the counts", t.case?.copy?.ts ?? '');
  const priv = inPrivate(t);
  expect(priv).toContain('**You** (written in the copy)');
  expect(priv).toContain('only the counts');
  const added = posted('D_OWNER', t.case?.copy?.ts ?? '').slice(copyBefore);
  expect(added).toHaveLength(1); // a marker only
  expect(textOf(added)).toContain('moved to');
  expect(textOf(added)).not.toContain('only the counts');
  expect(sent.at(-1)).toContain('only the counts');
  expect([t.turn?.by, t.turn?.place]).toEqual(['owner', 'case']);
  await tellsOwner(t, 'Will send only the counts.');
  await finish(t, 'Will send only the counts.');
  expect(inPrivate(t)).toContain('Will send only the counts.');
  expect(inCopy(t)).not.toContain('Will send only');
});

test("a case opened with one thread takes the owner's words there, as before", async () => {
  const t = await aCase();
  await ended(t);
  if (t.case) t.case.copy = { ...t.case.private }; // as cases opened before the copy was kept apart
  expect(machine.split(t)).toBe(false);
  await ownerSays(t, '98.1', 'is the engine real?');
  expect(sent.at(-1)).toContain('is the engine real?');
  expect(inPrivate(t)).not.toContain('moved to');
});

// Each message is answered where it was written: the owner's word in Alex's thread is answered there, not in the
// owner's DM, and is in the case like everyone's.
test("the owner asking in the colleague's thread is answered in that thread", async () => {
  const t = await aCase();
  chat.heard(ALEX_DM, '60.1', '60.3', OWNER); // the owner's words in the thread, as the listener hears them
  chat.heard(ALEX_DM, '60.1', '60.4', OWNER);
  await tasks.followUp(t, '<@BCOMPANION> bro why is there n+1', null, '60.3', 'thread');
  await settled();
  expect([t.turn?.by, t.turn?.place, machine.finalGoesTo(t)]).toEqual(['owner', 'thread', 'thread']);
  expect(sent.at(-1)).toContain('what you send there, "to": "Alex", Alex reads');
  bot.messages.length = 0;
  await tasks.followUp(t, '<@BCOMPANION> /status', null, '60.4', 'thread');
  await settled();
  const side = posted(ALEX_DM, '60.1').filter((m) => textOf(m).includes('It is checking the stack.'));
  expect(side.length).toBeGreaterThan(0);
  expect(textOf(side)).toContain('Side answer');
  expect(posted('D_OWNER').some((m) => textOf(m).includes('Side answer'))).toBe(false);
  const owners = ledger.items(t).filter((i) => i.kind === 'in' && i.by === OWNER);
  expect(owners.map((i) => i.text)).toEqual(['@BCOMPANION bro why is there n+1', '@BCOMPANION /status']); // as written
  expect(ledger.items(t).at(-1)?.to).toBe('colleague');
  expect(ledger.items(t).at(-1)?.side).toBeTruthy();
});

// The digest a side answer is written from holds the owner's private messages: it is asked without them wherever the
// owner does not read alone.
describe('a side answer where others read gets a digest without the owner private words', () => {
  let asks: boolean[] = [];
  const digestAsks = (): boolean[] => asks;
  beforeEach(() => {
    asks = [];
    spyOn(t3, 'digest').mockImplementation((_tid, opts) => {
      asks.push(opts?.shared === true);
      return Promise.resolve('record');
    });
  });

  test("the owner's status ask in the colleague's thread", async () => {
    const t = await aCase();
    await ended(t);
    await tasks.followUp(t, '<@BCOMPANION> $status', null, '60.4', 'thread');
    await settled();
    expect(digestAsks()).toEqual([true]);
  });

  test("the owner's queued follow-up in the colleague's thread, answered there on the side", async () => {
    const t = await aCase();
    spyOn(t3, 'send').mockResolvedValue({ ok: true, delivery: 'queued' });
    await tasks.followUp(t, '<@BCOMPANION> bro why is there n+1', null, '60.3', 'thread');
    await settled();
    expect(digestAsks()).toEqual([true]);
  });

  test("a colleague's status ask in a shared case", async () => {
    const t = await aCase();
    await ended(t);
    if (t.case) t.case.mode = 'shared';
    await tasks.followUp(t, '/status', null, '60.5', 'thread', 'U_ALEX');
    await settled();
    expect(digestAsks()).toEqual([true]);
  });

  test('the owner asking in their private thread still gets the whole record', async () => {
    const t = await aCase();
    await ended(t);
    await tasks.followUp(t, '/status', null, '61.5', 'case');
    await settled();
    expect(digestAsks()).toEqual([false]);
  });
});

test('the owner asking privately is answered privately', async () => {
  const t = await aCase();
  await tasks.followUp(t, '/status', null, '61.5', 'case');
  await settled();
  expect(posted('D_OWNER', t.case?.private.ts ?? '').some((m) => textOf(m).includes('It is checking the stack.'))).toBe(
    true,
  );
  expect(posted(ALEX_DM).some((m) => textOf(m).includes('It is checking the stack.'))).toBe(false);
});

test('the thinking line is edited where it was posted and follows the turn', async () => {
  const t = await aCase();
  expect(t.line?.ch).toBe(ALEX_DM);
  const old = t.line?.ts;
  await tasks.followUp(t, 'look at the logs first', null, '61.6', 'case'); // the owner, privately, mid-turn
  await settled();
  expect(t.line?.ch).toBe('D_OWNER');
  expect(bot.updates.some((u) => u.channel === ALEX_DM && u['ts'] === old)).toBe(true);
  bot.updates.length = 0;
  spyOn(t3, 'snapshot').mockResolvedValue(snapshot('running', 'Reading the logs', { running: true }));
  wait(MINUTE_MS); // past STATUS_EVERY (Python's test set it to 0)
  await tasks.tick(t);
  wait(MINUTE_MS); // its clock is due
  await tasks.tick(t);
  tasks.beat();
  await tasks.clockIdle(t.line?.ts ?? '');
  await settled();
  expect(bot.updates.length).toBeGreaterThan(0);
  expect(bot.updates.every((u) => u.channel === 'D_OWNER')).toBe(true);
});

test('an edit that adds the tag is a message to the companion', async () => {
  await aCase();
  setSettings({ access: ['U_ALEX'] });
  const calls: [string, string | null][] = [];
  spyOn(tasks, 'followUp').mockImplementation((_task, _text, _files, ts, _place, by) => {
    calls.push([ts, by ?? null]);
    return Promise.resolve();
  });
  const msg = { ts: '60.7', thread_ts: '60.1', user: 'U_ALEX' };
  const edit = { channel: ALEX_DM, subtype: 'message_changed', channel_type: 'im' };
  await receive(route, {
    ...edit,
    message: { ...msg, text: 'updates? (typo fixed)' },
    previous_message: { ...msg, text: 'x' },
  });
  expect(calls).toEqual([]); // an edit without a new tag changes nothing
  const tagged = {
    ...edit,
    message: { ...msg, text: '<@BCOMPANION> updates?' },
    previous_message: { ...msg, text: 'updates?' },
  };
  await receive(route, tagged);
  await receive(route, { ...tagged }); // Slack may send it twice
  expect(calls).toEqual([['60.7', 'U_ALEX']]);
});

// Ali's case from #engineering-core: the thread so far, his ask in a message of its own, then "@leafy" alone.
test('a case in a thread syncs the whole thread, and an ask written before the tag', async () => {
  setSettings({ access: ['U_ALEX'] });
  const thread: Json[] = [
    { ts: '70.1', user: 'U_ALI', text: 'Vercel Board looks neat' },
    { ts: '70.2', user: 'U_ALEX', text: 'compare it with the rust one' },
    { ts: '70.3', user: 'U_ALEX', text: 'its readme is too long, please read it all' },
    { ts: '70.4', user: 'U_ALEX', text: '<@BCOMPANION>' },
  ];
  if (slack) {
    const s = slack;
    spyOn(s, 'threadMessages').mockImplementation(() => Promise.resolve(thread.map((m) => s.threadMessage(m))));
  }
  bot.thread('C_TECH', '70.1').push(...thread.map((m) => ({ ...m })));
  await tasks.start('C_TECH', '70.1', '70.4', '<@BCOMPANION>', null, 'U_ALEX');
  await settled();
  const t = taskAt('C_TECH', '70.1');
  const said = () =>
    ledger
      .items(t)
      .filter((i) => i.kind === 'in')
      .map((i) => [i.label, i.text]);
  expect(said()).toEqual([
    ['Ali', 'Vercel Board looks neat'],
    ['Alex', 'compare it with the rust one\nits readme is too long, please read it all'],
  ]);
  expect(t.title.startsWith('compare it with the rust one')).toBe(true);
  let copy = inCopy(t);
  expect(copy.indexOf('Vercel Board looks neat')).toBeLessThan(copy.indexOf('compare it'));
  expect(copy.indexOf('compare it')).toBeLessThan(copy.indexOf('readme is too long'));

  bot.messages.length = 0;
  await receive(route, bot.say('C_TECH', '70.1', '70.6', 'U_ALI', 'nice'));
  const later = bot.say('C_TECH', '70.1', '70.7', 'U_ALEX', '<@BCOMPANION>');
  await receive(route, later, true);
  await receive(route, { ...later }, true); // Slack sends a tag as app_mention and as message
  expect(said().slice(2)).toEqual([
    ['Ali', 'nice'],
    ['Alex', '@BCOMPANION'],
  ]);
  copy = inCopy(t);
  expect(copy).toContain('nice');
  expect(copy).toContain('"text":"@BCOMPANION"'); // each once, as written
});

describe('a command the agent hands over', () => {
  const handed = async (t: Task, item: Json) =>
    (receipts(await agentSends(t, [{ type: 'command', ...item }])) as Json[]).at(-1);

  test("status runs for whoever asked, where they asked, with a colleague's view", async () => {
    const t = await aCase();
    expect(await handed(t, { name: 'status' })).toMatchObject({ type: 'command', state: 'applied' });
    expect(textOf(posted(ALEX_DM))).toContain('Your tasks: I fixed them (running)');
    expect(inPrivate(t)).not.toContain('Your tasks:');
  });

  test('an unknown name is refused with the names there are', async () => {
    const t = await aCase();
    const receipt = await handed(t, { name: 'deploy' });
    expect(receipt).toMatchObject({ type: 'command', state: 'refused' });
    expect(receipt?.['note']).toBe('no command "deploy": it is one of status, watch, assign');
  });

  test("a colleague's turn can't run assign", async () => {
    const t = await aCase();
    const receipt = await handed(t, { name: 'assign', rest: '@Alex shop' });
    expect(receipt).toMatchObject({ state: 'refused', note: 'only the owner may run assign' });
    expect(textOf(bot.messages)).not.toContain('requests');
  });

  test("assign in the owner's turn is confirmed to the owner alone", async () => {
    projects.useProfiles(
      () =>
        new Map([
          [
            '/workspace/shop',
            { title: 'Shop', root: '/workspace/shop', names: new Set(), repos: new Set(), vocab: new Set() },
          ],
        ]),
    );
    const t = await aCase();
    await ended(t);
    await ownerSays(t, '95.1', 'their asks belong in the shop project');
    expect(await handed(t, { name: 'assign', rest: '<@U0000000003> shop' })).toMatchObject({ state: 'applied' });
    expect(inPrivate(t)).toContain('requests now open in Shop.');
    expect(textOf(posted(ALEX_DM))).not.toContain('requests now open');
    projects.useProfiles(null);
  });

  test('a watch takes its rest, and only from someone who may start one', async () => {
    const start = spyOn(watchChat, 'start').mockResolvedValue();
    const t = await aCase();
    expect(await handed(t, { name: 'watch', rest: 'soon' })).toMatchObject({ state: 'refused' });
    spyOn(chat, 'hasAccessIn').mockReturnValue(false);
    const denied = await handed(t, { name: 'watch', rest: 'acme/api#3' });
    expect(denied).toMatchObject({ state: 'refused', note: 'they may not start a watch here' });
    expect(start).not.toHaveBeenCalled();
    mock.restore();
    const again = spyOn(watchChat, 'start').mockResolvedValue();
    spyOn(chat, 'hasAccessIn').mockReturnValue(true);
    expect(await handed(t, { name: 'watch', rest: 'acme/api#3' })).toMatchObject({ state: 'applied' });
    expect(again.mock.calls[0]?.[1]).toEqual({ prs: ['acme/api#3'], hours: undefined });
  });
});
