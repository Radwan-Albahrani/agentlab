import { bot, fresh, got, setSettings, slack, t3Quiet } from '../../support/harness.ts';
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { epoch, stamp } from '@agentlab/t3/db';
import { RESTART_CUT_S } from '@agentlab/t3/ended';
import { useSlack } from '#companion/src/chat/slack-ref.ts';
import * as asks from '#companion/src/asks.ts';
import { AGENT_DOWN_LIMIT, COMP, RESUME_GRACE } from '#companion/src/config.ts';
import * as errands from '#companion/src/errands.ts';
import * as ledger from '#companion/src/ledger.ts';
import * as machine from '#companion/src/machine.ts';
import * as mirror from '#companion/src/features/cases/utils/mirror.ts';
import type { Json, Task } from '#companion/src/shapes.ts';
import { key, state } from '#companion/src/state.ts';
import * as t3 from '#companion/src/t3.ts';
import * as tasks from '#companion/src/tasks.ts';
import { aTask, agentSends, noT3Rows, snapshot, t3Rows } from '../../support/helpers-tasks.ts';

beforeEach(async () => {
  await fresh();
  useSlack(slack); // errands' Slack-only parts (the harness should set this; see helpers-tasks.ts)
});
afterEach(() => {
  mock.restore();
  noT3Rows();
});

const ERRAND_CASE: Task['case'] = {
  head: 'errand',
  mode: 'private',
  copy: null,
  private: { ch: 'D_OWNER', ts: '9.1' },
};

function snap(status: string | null, answer: string | null = null, extra: Partial<t3.Snapshot> = {}): void {
  spyOn(t3, 'snapshot').mockImplementation(snapshot(status, answer, extra));
}

// The T3 server started `s` seconds ago.
function restartedAgo(s: number): void {
  spyOn(t3, 'serverStarted').mockReturnValue(Date.now() / 1000 - s);
}

function kinds(t: Task, ...fields: string[]): unknown[][] {
  return ledger.items(t).map((i) => fields.map((f) => (i as Json)[f]));
}

test('a finished turn posts the answer', async () => {
  t3Quiet();
  snap('completed', 'The queue is empty.');
  const t = aTask();
  await tasks.tick(t);
  expect(machine.running(t)).toBe(false);
  expect(machine.outcome(t)).toBe('answered');
  expect(t.phase).toBe('answered');
  expect(bot.text()).toContain('queue is empty');
  expect(kinds(t, 'kind', 'to', 'state')).toEqual([['final', 'thread', 'sent']]);
});

test('a turn ending in a question answered by message closes and asks', async () => {
  t3Quiet();
  const item = { questions: [{ question: 'Which one?', options: [{ label: 'Staging' }, { label: 'Prod' }] }] };
  snap('completed', 'Could you send a link to the new feedback?', { asked: [item] });
  const t = aTask();
  await tasks.tick(t);
  expect(machine.running(t)).toBe(false);
  expect(machine.outcome(t)).toBe('asked');
  expect(t.phase).toBe('waiting_answer');
  expect(t.question).toBeTruthy();
  expect(t.options).toEqual({ '1': 'Staging', '2': 'Prod' });
  expect(bot.text()).toContain('send a link');
  expect(bot.text()).toContain('Staging');
});

test('a busy model gets an automatic continue', async () => {
  t3Quiet();
  snap('failed');
  spyOn(t3, 'runError').mockReturnValue('{"message": "Selected model is at capacity"}');
  const t = aTask();
  await tasks.tick(t);
  expect(machine.running(t)).toBe(true);
  expect(t.retry?.state).toBe('waiting');
  expect(t.retry?.count).toBe(1);
});

test('with auto retry off the failure is reported', async () => {
  t3Quiet();
  setSettings({ auto_retry: false });
  snap('failed');
  spyOn(t3, 'runError').mockReturnValue('{"message": "Selected model is at capacity"}');
  const t = aTask();
  await tasks.tick(t);
  expect(machine.running(t)).toBe(false);
  expect(machine.outcome(t)).toBe('failed');
  expect(t.phase).toBe('failed');
});

test('an errand that needs nothing closes quietly', async () => {
  t3Quiet();
  snap('completed', 'NO_ACTION: only Sam can decide this');
  const t = aTask({ who: 'U_ALEX', kind: 'errand', case: ERRAND_CASE, extra: { channel: 'D_OWNER' } });
  await tasks.tick(t);
  expect(machine.outcome(t)).toBe('nothing_to_do');
  expect(t.phase).toBe('nothing_to_do');
  expect(t.closed?.endsWith('Nothing needed')).toBe(true);
  expect(bot.messages).toEqual([]);
  const last = ledger.items(t).at(-1);
  expect([last?.state, last?.text]).toEqual(['silent', 'only Sam can decide this']);
});

// An errand whose turn ends with `answer`; -> [task, what the errand saw of its turn's end, in order].
async function errandTurn(answer: string): Promise<[Task, unknown[][]]> {
  snap('completed', answer);
  const seen: unknown[][] = [];
  const closeHead = errands.closeHead;
  const afterTurn = errands.afterTurn;
  spyOn(errands, 'closeHead').mockImplementation(async (t, line, emoji) => {
    seen.push(['head', line, machine.running(t)]);
    await closeHead(t, line, emoji);
  });
  spyOn(errands, 'afterTurn').mockImplementation(async (t, completed) => {
    seen.push(['after_turn', completed, machine.running(t)]);
    await afterTurn(t, completed);
  });
  const t = aTask({ who: 'U_ALEX', kind: 'errand', case: ERRAND_CASE, extra: { channel: 'D_OWNER' } });
  await tasks.tick(t);
  return [t, seen];
}

test('an errand needing nothing closes its head then sends what waited while its turn still runs', async () => {
  t3Quiet();
  const [t, seen] = await errandTurn('NO_ACTION: only Sam can decide this');
  expect(seen).toEqual([
    ['head', ':white_check_mark: Nothing needed', true],
    ['after_turn', true, true],
  ]);
  expect(machine.outcome(t)).toBe('nothing_to_do');
  expect(t.closed?.endsWith('Nothing needed')).toBe(true);
});

test('any other errand turn leaves the head and sends what waited', async () => {
  t3Quiet();
  const [t, seen] = await errandTurn('Done: Alex has access now.');
  expect(seen).toEqual([['after_turn', true, true]]);
  expect(machine.outcome(t)).toBe('answered');
});

test("a failure at the turn's end stops it there", async () => {
  t3Quiet();
  snap('completed', 'Done.');
  spyOn(errands, 'afterTurn').mockRejectedValue(new Error('division by zero'));
  const t = aTask({ who: 'U_ALEX', kind: 'errand', extra: { channel: 'D_OWNER' } });
  expect(tasks.tick(t)).rejects.toThrow('division by zero');
  await Bun.sleep(0);
  expect(machine.running(t)).toBe(true);
});

test('a turn with nothing new posts nothing', async () => {
  t3Quiet();
  snap('completed', 'NO_REPLY: edited the earlier reply to add #6291');
  const t = aTask();
  await tasks.tick(t);
  expect(machine.running(t)).toBe(false);
  expect(machine.outcome(t)).toBe('silent');
  expect(bot.text()).not.toContain('NO_REPLY');
  expect(bot.text()).not.toContain('6291');
});

test.each([
  ['status?', true],
  ["how's it going", true],
  ['any update?', true],
  ["what's going on?", true],
  ['where is it at', true],
  ['updates?', true],
  ['update', true],
  ['any news?', true],
  ['push the updates', false],
  ['fix the status badge', false],
  ['check the status page and update the docs please now', false],
])('status questions are told apart from instructions: %p', (message, isStatus) => {
  expect(tasks.isStatusAsk(message)).toBe(isStatus);
});

test('a child cut off by a restart holds the turn until T3 resumes it', async () => {
  // the lead ended its turn waiting on QA; a restart interrupted QA's run: nothing is over yet
  t3Quiet();
  const before = new Date(Date.now() - 5000).toISOString();
  restartedAgo(10);
  snap('completed', 'Waiting on the QA child thread.', { last_done: before, interrupted_at: stamp() });
  const t = aTask();
  await tasks.tick(t);
  expect(machine.running(t)).toBe(true);
  expect(bot.text()).not.toContain('Waiting on the QA');
});

test('a helper cut well before the lead ran and ended again does not hold the turn', async () => {
  // a usage limit cut a helper, the lead started it again and finished 132 s later: nothing is left for T3 to resume
  t3Quiet();
  const cut = new Date(Date.now() - 132_000).toISOString();
  snap('completed', 'The review is published.', { last_done: stamp(), interrupted_at: cut });
  const t = aTask();
  await tasks.tick(t);
  expect(machine.running(t)).toBe(false);
  expect(machine.outcome(t)).toBe('answered');
});

test('a helper cut just before the lead ended still holds the turn for T3 to resume it', async () => {
  // a restart cut QA and the lead's carried-on turn ended at once, before T3 got to QA
  t3Quiet();
  const cut = new Date(Date.now() - 30_000).toISOString();
  restartedAgo(31);
  snap('completed', 'Waiting on the QA child thread.', { last_done: stamp(), interrupted_at: cut });
  const t = aTask();
  await tasks.tick(t);
  expect(machine.running(t)).toBe(true);
});

test('a cut off run that T3 never resumes ends the turn after the grace', async () => {
  t3Quiet();
  snap('completed', 'Waiting on the QA child thread.', { interrupted_at: '2026-01-01T00:00:00Z' });
  const t = aTask();
  await tasks.tick(t);
  expect(machine.running(t)).toBe(false);
});

test('nothing is concluded while the agent is down', async () => {
  t3Quiet();
  snap('completed', 'Done.');
  spyOn(t3, 'agentUp').mockResolvedValue(false);
  const t = aTask();
  await tasks.tick(t);
  expect(machine.running(t)).toBe(true);
  expect(t.down_since).toBeTruthy();
  t.down_since = (t.down_since ?? 0) - (AGENT_DOWN_LIMIT + 1); // down for too long: decide as before
  await tasks.tick(t);
  expect(machine.running(t)).toBe(false);
  expect(machine.outcome(t)).toBe('answered');
});

test('history lists what was done with the person lately', () => {
  setSettings({ github_people: [{ github: 'alex-gh', slack: 'U_ALEX' }] });
  const now = epoch(stamp());
  const review = { id: 'example/app#57', title: 'group trees', author: 'Alex-GH', asked_by: [] };
  aTask({ running: false, extra: { channel: 'C1', thread_ts: '1.1', thread: 'T_R', review } });
  aTask({
    running: false,
    who: 'U_ALEX',
    kind: 'colleague',
    extra: { channel: 'C1', thread_ts: '2.1', thread: 'T_G', title: 'Fix the export' },
  });
  aTask({
    running: false,
    who: 'U_ALI',
    kind: 'colleague',
    extra: { channel: 'C1', thread_ts: '3.1', thread: 'T_OTHER', title: 'Not Alex' },
  });
  aTask({
    running: false,
    who: 'U_ALEX',
    kind: 'colleague',
    extra: { channel: 'C1', thread_ts: '4.1', thread: 'T_OLD', start: '2026-01-01T00:00:00Z' },
  });
  aTask({
    who: 'U_ALEX',
    kind: 'colleague',
    extra: { channel: 'C1', thread_ts: '5.1', thread: 'T_NOW', title: 'Still going' },
  });
  const lines = tasks.historyWith('U_ALEX', now);
  expect(lines).toHaveLength(3);
  expect(lines[0]).toContain('Reviewed example/app#57 (group trees): answered · T3 chat T_R');
  expect(lines[1]).toContain('Task "Fix the export": answered · T3 chat T_G');
  expect(lines[2]).toContain('Task "Still going": in progress · T3 chat T_NOW');
});

test('a new message in a DM sees the last days and its history', async () => {
  t3Quiet();
  const calls: Json[] = [];
  const sent: string[] = [];
  spyOn(bot.conversations, 'history').mockImplementation((kw: Json) => {
    calls.push(kw);
    return Promise.resolve({ ok: true, messages: [{ ts: '80.1', user: 'U_ALEX', text: 'I fixed them' }] });
  });
  spyOn(t3, 'startThread').mockImplementation((_p, _t, message) => {
    sent.push(message);
    return Promise.resolve(['T_NEW', '']);
  });
  spyOn(tasks, 'historyWith').mockReturnValue(['- [9:58 AM] Reviewed example/app#57: posted']);
  await tasks.start('D_U_ALEX', '80.1', '80.1', 'I fixed them', null, 'U_ALEX');
  const first = calls[0] ?? {};
  expect(Number(first['latest']) - Number(first['oldest'])).toBe(3 * 86400);
  expect(first['limit']).toBe(20);
  expect(sent[0]).toContain('the 3 days before it');
  expect(sent[0]).toContain('Reviewed example/app#57');
});

for (const ask of ['status?', 'btw did you run the e2e tests?', '/btw which branch?']) {
  for (const busy of [true, false]) {
    test(`a side question is answered by the quick model and never reaches the chat: ${ask} busy=${busy}`, async () => {
      t3Quiet();
      const sent: string[] = [];
      const asked: string[] = [];
      spyOn(t3, 'busy').mockReturnValue(busy);
      spyOn(t3, 'send').mockImplementation((_tid, msg) => {
        sent.push(msg);
        return Promise.resolve({ ok: true });
      });
      spyOn(t3, 'digest').mockReturnValue('Running: yes\n- reasoning: running the e2e tests');
      spyOn(t3, 'triage').mockImplementation((prompt) => {
        asked.push(prompt);
        return Promise.resolve({ ok: true, text: 'Running the e2e tests.', error: '' });
      });
      const t = aTask({ running: busy });
      const turn = { ...t.turn };
      await tasks.followUp(t, ask, null, '9.5', 'thread');
      expect(sent).toEqual([]);
      expect(asked[0]).toContain('running the e2e tests');
      expect((asked[0]?.split('Question: ')[1] ?? '').slice(0, 8)).not.toContain('btw');
      expect(bot.text()).toContain('Running the e2e tests.');
      expect(bot.text()).toContain("the agent wasn't interrupted");
      expect(t.turn).toEqual(turn); // a side answer is no turn
    });
  }
}

test('without the quick model a status ask gets the plain summary', async () => {
  t3Quiet();
  spyOn(t3, 'digest').mockReturnValue('');
  spyOn(t3, 'triage').mockResolvedValue({ ok: false, text: '', error: 'down' });
  snap('completed', 'x', { running: true });
  spyOn(t3, 'openRunSince').mockReturnValue(null);
  spyOn(t3, 'lastAnswer').mockReturnValue('Half way through the migration.');
  await tasks.followUp(aTask(), 'status?', null, '9.6', 'thread');
  expect(bot.text()).toContain('Half way through the migration');
});

for (const mode of ['private', 'shared'] as const) {
  test(`a colleague's status ask gets the record only in a shared case: ${mode}`, async () => {
    // private: the agent's work is for the owner, so the ask goes to the agent; shared: the thread is public anyway
    t3Quiet();
    spyOn(t3, 'digest').mockReturnValue('r');
    spyOn(t3, 'triage').mockResolvedValue({ ok: true, text: 'Reviewing PR 6257.', error: '' });
    const t = aTask({
      who: 'U_ALEX',
      kind: 'colleague',
      case: { head: 'own', mode, copy: { ch: 'D_OWNER', ts: '61.0' }, private: { ch: 'D_OWNER', ts: '61.1' } },
      extra: { channel: 'D_U_ALEX', thread_ts: '60.1' },
    });
    mirror.begin(t);
    slack?.noticed(bot.say('D_U_ALEX', '60.1', '60.5', 'U_ALEX', 'any update?'));
    await tasks.followUp(t, 'any update?', null, '60.5', 'thread', 'U_ALEX');
    const inCopy = bot.messages.filter((m) => m['channel'] === 'D_OWNER' && m['thread_ts'] === '61.0');
    expect(JSON.stringify(inCopy)).toContain('any update?'); // copied into the case's copy
    const theirs = bot.messages.some(
      (m) => m['channel'] === 'D_U_ALEX' && JSON.stringify(m).includes('Reviewing PR 6257.'),
    );
    expect(theirs).toBe(mode === 'shared');
  });
}

for (const delivery of ['queued', 'started']) {
  test(`a follow-up that waits behind the running turn says so: ${delivery}`, async () => {
    t3Quiet();
    spyOn(t3, 'send').mockResolvedValue({ ok: true, delivery });
    spyOn(t3, 'digest').mockReturnValue('r');
    spyOn(t3, 'triage').mockResolvedValue({ ok: true, text: 'Running the deep reviews.', error: '' });
    await tasks.followUp(aTask(), 'the table looks broken on mobile', null, '9.7', 'thread');
    const { settled } = await import('#companion/src/later.ts');
    await settled();
    const told = 'Queued: the agent reads this when its current step ends. Right now: Running the deep reviews.';
    expect(bot.text().includes(told)).toBe(delivery === 'queued');
  });
}

// The quick model's verdict on every ask; -> the prompts it was given.
function sizedAs(word: string): string[] {
  const asked: string[] = [];
  spyOn(t3, 'triage').mockImplementation((prompt) => {
    asked.push(prompt);
    return Promise.resolve({ ok: true, text: word, error: '' });
  });
  return asked;
}

// Every chat started: [prompt, tier]; a DM with nothing before the ask.
function starts(): [string, string][] {
  spyOn(bot.conversations, 'history').mockResolvedValue({ ok: true, messages: [] });
  const begun: [string, string][] = [];
  spyOn(t3, 'startThread').mockImplementation((_p, _t, message, _id, tier) => {
    begun.push([message, tier ?? 'default']);
    return Promise.resolve(['T_NEW', '']);
  });
  return begun;
}

function onlyTask(): Task {
  const all = Object.values(state.tasks);
  expect(all).toHaveLength(1);
  return got(all[0], 'task');
}

test('a question starts on the standard model and is answered there', async () => {
  t3Quiet();
  const asked = sizedAs('standard');
  const begun = starts();
  await tasks.start('D_OWNER', '70.1', '70.1', 'how many CI runs failed this week?');
  expect(begun).toHaveLength(1);
  const [prompt, tier] = begun[0] ?? ['', ''];
  expect(tier).toBe('leafy'); // the owner's tier for tasks, which Accounts resolves
  expect(asked[0]).toContain('how many CI runs failed this week?');
  expect(asked[0]).toContain('Reply with one word: standard or deep.');
  expect(prompt).toContain('## You are on the standard model');
  expect(prompt).toContain('"type": "escalate"');
  const t = onlyTask();
  expect(t.model).toBe('standard');
  snap('completed', '3 of 41.');
  await tasks.tick(t);
  expect(machine.outcome(t)).toBe('answered');
  expect(bot.text()).toContain('3 of 41.');
});

for (const verdict of [
  { ok: false, text: '', error: 'down' },
  { ok: true, text: 'maybe', error: '' },
]) {
  test(`an unsized ask starts on the standard model: ${verdict.text || verdict.error}`, async () => {
    t3Quiet();
    spyOn(t3, 'triage').mockResolvedValue(verdict);
    const begun = starts();
    await tasks.start('D_OWNER', '71.1', '71.1', 'hi');
    expect(begun.map(([, tier]) => tier)).toEqual(['leafy']);
  });
}

test('a deep ask starts on the default model with no hand-on', async () => {
  t3Quiet();
  sizedAs('deep');
  const begun = starts();
  await tasks.start('D_OWNER', '72.1', '72.1', 'fix the flaky login test across the auth modules and open a PR');
  expect(begun).toHaveLength(1);
  const [prompt, tier] = begun[0] ?? ['', ''];
  expect(tier).toBe('default');
  expect(prompt).not.toContain('escalate');
  // the owner writing in T3 keeps the answer there unless the agent sends it
  expect(prompt).toContain('writes to you in T3 during this task, your final message from then on stays in T3');
  expect(onlyTask().model).toBe('default');
});

test('a task too big for the standard model moves once to the default model in the same chat', async () => {
  t3Quiet();
  const switched: string[] = [];
  const sent: [string, string][] = [];
  const runs = { after: false };
  spyOn(t3, 'escalate').mockImplementation((tid) => {
    switched.push(tid);
    return Promise.resolve({ ok: true });
  });
  spyOn(t3, 'send').mockImplementation((tid, msg) => {
    sent.push([tid, msg]);
    return Promise.resolve({ ok: true });
  });
  spyOn(t3, 'runAfter').mockImplementation(() => runs.after);
  const t = aTask({ extra: { model: 'standard' } });
  await agentSends(t, [{ type: 'escalate', why: 'needs a code change' }]);
  expect(switched).toEqual(['T1']);
  expect(t.model).toBe('default');
  expect(sent).toHaveLength(1);
  expect(sent[0]?.[0]).toBe('T1');
  expect(sent[0]?.[1]).toContain('needs a code change'); // the same chat: it has the whole conversation
  snap('completed', 'NO_REPLY: escalated');
  await tasks.tick(t); // the standard run is over, the default model's has yet to start: the turn goes on
  expect(machine.running(t)).toBe(true);
  expect(bot.text()).not.toContain('escalated');
  runs.after = true;
  snap('completed', 'Fixed it: PR #12.');
  await tasks.tick(t);
  expect(machine.outcome(t)).toBe('answered');
  expect(bot.text()).toContain('Fixed it');
  expect(kinds(t, 'kind', 'text')).toEqual([['final', 'Fixed it: PR #12.']]); // one answer
  expect('escalated' in t).toBe(false);
  await agentSends(t, [{ type: 'escalate', why: 'again' }]); // already on the default model: nothing happens
  expect(switched).toEqual(['T1']);
  expect(sent).toHaveLength(1);
});

test('a run a T3 restart cancelled holds the turn until T3 carries on', async () => {
  t3Quiet();
  const t = aTask();
  restartedAgo(5);
  snap('cancelled');
  await tasks.tick(t);
  expect(machine.running(t)).toBe(true);
  expect(bot.text()).not.toContain('Stopped');
  snap('completed', 'Carried on and done.');
  await tasks.tick(t);
  expect(machine.outcome(t)).toBe('answered');
  expect(bot.text()).toContain('Carried on and done.');
});

test('a cancelled run nothing carries on ends the turn as stopped', async () => {
  t3Quiet();
  const t = aTask();
  snap('cancelled', null, { last_done: stamp(Date.now() / 1000 - tasks.CANCEL_GRACE - 1) });
  await tasks.tick(t);
  expect(machine.outcome(t)).toBe('stopped');
  expect(bot.text()).toContain('Stopped');
});

const ago = (s: number) => stamp(Date.now() / 1000 - s);

test('a run interrupted with no restart around is its owner stopping it in T3: stopped, no grace', async () => {
  t3Quiet();
  const t = aTask();
  restartedAgo(3600);
  snap('interrupted', null, { last_done: ago(RESTART_CUT_S + 5), interrupted_at: ago(RESTART_CUT_S + 5) });
  await tasks.tick(t);
  expect(machine.outcome(t)).toBe('stopped');
});

test('an interrupt after the server started and under the window ago is unsure: the turn looks again', async () => {
  t3Quiet();
  const t = aTask();
  restartedAgo(3600);
  snap('interrupted', null, { last_done: ago(5), interrupted_at: ago(5) });
  await tasks.tick(t);
  expect(machine.running(t)).toBe(true);
});

test('a run interrupted right after a T3 restart is held for T3 to resume it, then stopped once the grace is over', async () => {
  t3Quiet();
  const t = aTask();
  restartedAgo(30);
  snap('interrupted', null, { last_done: ago(20), interrupted_at: ago(20) });
  await tasks.tick(t);
  expect(machine.running(t)).toBe(true);
  restartedAgo(RESUME_GRACE + 100);
  snap('interrupted', null, { last_done: ago(RESUME_GRACE + 1), interrupted_at: ago(RESUME_GRACE + 1) });
  await tasks.tick(t);
  expect(machine.outcome(t)).toBe('stopped');
});

test("the owner's stop through the companion is never read as a restart's cut, even right after a restart", async () => {
  t3Quiet();
  const t = aTask();
  restartedAgo(30);
  snap('', null, { running: true });
  const stop = spyOn(t3, 'stop').mockResolvedValue({ ok: true });
  spyOn(t3, 'settles').mockResolvedValue(false); // T3 slow to show it settled: not told stopped yet
  expect(await tasks.stopByOwner(t)).toContain('still shows it running');
  expect(stop).toHaveBeenCalled();
  expect(t.owner_stop).toBeGreaterThan(0);
  snap('interrupted', null, { last_done: ago(5), interrupted_at: ago(5) });
  await tasks.tick(t);
  expect(machine.outcome(t)).toBe('stopped'); // its own pass ends it at once
});

test("the owner's stop from the hub stops the chat and its helpers, and the turn is stopped once T3 settles them", async () => {
  t3Quiet();
  const t = aTask();
  snap('completed', null, { workers: [['T_HELPER', 'lane', true]] });
  const stop = spyOn(t3, 'stop').mockResolvedValue({ ok: true });
  const settles = spyOn(t3, 'settles').mockResolvedValue(false);
  expect(await tasks.stopByOwner(t)).toContain('still shows it running');
  expect(machine.running(t)).toBe(true); // not said stopped on T3 taking the stop alone
  settles.mockResolvedValue(true);
  expect(await tasks.stopByOwner(t)).toBe('');
  expect(stop.mock.calls.map((c) => c[0])).toEqual([t.thread, 'T_HELPER', t.thread, 'T_HELPER']);
  expect(machine.outcome(t)).toBe('stopped');
  expect(t.retry?.count).toBe(0);
  expect(await tasks.stopByOwner(t)).toBe(''); // over already: nothing to stop
  stop.mockResolvedValue({ ok: false, error: 'T3 is down' });
  machine.beginTurn(t, 'owner', 'thread');
  expect(await tasks.stopByOwner(t)).toContain('T3 refused the stop (T3 is down)');
  expect(machine.running(t)).toBe(true);
});

test("the hub's stop of a task that already ended, or that is unknown, is a quiet no-op", async () => {
  t3Quiet();
  const t = aTask({ running: false, outcome: 'stopped' });
  const stop = spyOn(t3, 'stop').mockResolvedValue({ ok: true });
  const logged = spyOn(COMP, 'event');
  await asks.stop(key(t.channel, t.thread_ts));
  await asks.stop('C9:no.such:review-x-1-stamp');
  expect(stop).not.toHaveBeenCalled();
  expect(logged.mock.calls.filter((c) => c[0] === 'failed')).toEqual([]);
  expect(machine.outcome(t)).toBe('stopped');
});

// t3.snapshot() of a turn under way (status null) or ended, whose latest ask was typed in T3 (or not: null).
function midTurn(typed: string | null, status: string | null = null, answer: string | null = null): void {
  if (status) snap(status, answer, { typed });
  else snap('', null, { running: true, typed });
}

test('a message typed in T3 mid-turn takes the turn there and nothing reaches Slack unless the agent sends it', async () => {
  t3Quiet();
  const told: string[] = [];
  spyOn(t3, 'send').mockImplementation((_tid, msg) => {
    told.push(msg);
    return Promise.resolve({ ok: true });
  });
  const t = aTask();
  midTurn('Why the PR title change');
  await tasks.tick(t);
  expect(machine.running(t)).toBe(true);
  expect(machine.inT3(t)).toBe(true);
  expect(t.line).toBeNull();
  expect(bot.text()).toContain('continued in T3'); // its thinking line says where the answer is
  expect(told).toEqual([]); // the task's prompt already says its answer then stays in T3
  const before = bot.messages.length;
  midTurn('Why the PR title change', 'completed', "I didn't rename #6832.");
  await tasks.tick(t);
  expect(machine.outcome(t)).toBe('answered');
  expect(bot.messages).toHaveLength(before);
  expect(bot.text()).not.toContain('6832');
  expect(ledger.items(t)).toEqual([]);
});

test('a bare continue typed in T3 keeps the turn in Slack', async () => {
  t3Quiet();
  const t = aTask();
  midTurn('Continue', 'completed', 'Found it: she was signed out.');
  await tasks.tick(t);
  expect(machine.inT3(t)).toBe(false);
  expect(bot.text()).toContain('Found it');
});

test('after a T3 turn the next Slack message is answered in Slack', async () => {
  t3Quiet();
  const t = aTask();
  midTurn('Why the PR title change', 'completed', "I didn't rename #6832.");
  await tasks.tick(t);
  expect(machine.inT3(t)).toBe(true);
  expect(machine.running(t)).toBe(false);
  await tasks.followUp(t, 'deploy it to prod', null, '9.7', 'thread');
  expect(machine.running(t)).toBe(true);
  expect(machine.inT3(t)).toBe(false);
  midTurn(null, 'completed', 'Deployed.'); // the companion's own send
  await tasks.tick(t);
  expect(bot.text()).toContain('Deployed.');
  expect(bot.text()).not.toContain('6832');
  expect(kinds(t, 'kind', 'to', 'text')).toEqual([['final', 'thread', 'Deployed.']]);
});

test("the latest ask is the owner's only when they typed it in T3", () => {
  const db = t3Rows();
  const add = db.prepare(
    `insert into orchestration_v2_projection_messages (message_id, thread_id, role, streaming, created_at, payload_json)
     values (?, 'T1', 'user', 0, ?, ?)`,
  );
  // T3's message payloads: the companion's ask (mcp), the owner typing (mobile), T3's own note (server), the companion's
  const payloads = JSON.parse(
    readFileSync(join(import.meta.dir, '..', '..', 'support', 'fixtures', 't3', 'asks.json'), 'utf8'),
  ) as Json[];
  const ask = (n: number): string | null => {
    add.run(`m${n}`, `2026-12-02T15:5${n}:00Z`, JSON.stringify(payloads[n]));
    return t3.snapshot('T1', '9999').typed;
  };
  expect(ask(0)).toBeNull();
  expect(ask(1)).toBe('Why the PR title change');
  expect(ask(2)).toBe('Why the PR title change');
  expect(ask(3)).toBeNull();
  db.close();
});
