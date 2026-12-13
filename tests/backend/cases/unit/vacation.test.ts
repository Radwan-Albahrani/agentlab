import { OWNER, bot, click, fresh, receive, setSettings, user } from '#tests/backend/support/companion/harness.ts';
import { beforeEach, expect, mock, setSystemTime, spyOn, test } from 'bun:test';
import { VACATION_BATCH_MS, VACATION_MARKER, VACATION_REPLY_GAP_MS } from '@agentlab/core/vacation-rules';
import { COMP, config } from '#tests/backend/support/companion/env.ts';
import { bridgeClient as t3 } from '#backend/src/features/chats/index.ts';
import { chat, slack } from '#backend/src/features/channels/index.ts';
import { routing } from '#backend/src/features/companions/index.ts';
import * as requests from '#backend/src/features/cases/utils/requests.ts';
import * as vacation from '#backend/src/features/cases/utils/vacation.ts';
import * as reply from '#backend/src/features/cases/utils/vacation-reply.ts';
import { decisions, keyOf, ledger, settled, state, type Json, type Task } from '#backend/src/features/tasks/index.ts';
import { agentSends, knowName } from '#tests/backend/support/companion/helpers-decisions.ts';
import { events as eventsTable } from '@agentlab/platform/companion/tables';

const PICKED = 'C_TECH'; // a channel the companion is in
const IN_AN_HOUR = () => new Date(Date.now() + 3_600_000).toISOString();
let prompts: string[] = [];

function on(over: Json = {}): void {
  setSettings({ vacation: true, vacation_places: ['dms', PICKED], ...over });
}

beforeEach(async () => {
  mock.restore();
  await fresh();
  delete state.vacation;
  decisions.reset();
  COMP.db.delete(eventsTable).run();
  await knowName(OWNER);
  await knowName('U_ALI');
  vacation.forgetThreads();
  prompts = [];
  user.rootUser = 'U_NOBODY'; // the person is in no thread, unless a test says so
  spyOn(t3, 'startThread').mockImplementation((_project, _title, prompt, _key, tier) => {
    prompts.push(prompt);
    startedOn.push(String(tier));
    return Promise.resolve(['T_VAC', '']);
  });
  startedOn = [];
  advised = [];
  advice = [];
  answers = [];
  limits = [];
  failures = [];
  looked = [];
  firstLooks = [];
  firstLimits = [];
  // the first look (the quick tier) says "not trivial" unless the test queued another answer or a usage limit
  // the advisor (the deep tier): approves unless the test queued another answer, a usage limit or a failure
  spyOn(t3, 'triage').mockImplementation((prompt, model, effort) => {
    if (model === 'quick') {
      looked.push([prompt, effort]);
      const limited = firstLimits.shift();
      if (limited) return Promise.resolve({ ok: false, text: '', error: 'usage limit', limited });
      return Promise.resolve({ ok: true, text: firstLooks.shift() ?? '{"trivial": false}', error: '' });
    }
    advised.push(prompt);
    advice.push([model, effort]);
    const limited = limits.shift();
    if (limited) return Promise.resolve({ ok: false, text: '', error: 'usage limit', limited });
    const failure = failures.shift();
    if (failure) return Promise.resolve({ ok: false, text: '', error: failure, away: true });
    return Promise.resolve({ ok: true, text: answers.shift() ?? verdict('approve'), error: '' });
  });
});

let startedOn: string[] = []; // the tier each draft turn ran on
let looked: (string | undefined)[][] = []; // each first look: its prompt and effort
let firstLooks: string[] = [];
let firstLimits: { resetsAt: number | null }[] = [];
let advised: string[] = []; // each prompt the advisor was asked
let advice: (string | undefined)[][] = []; // its tier and effort
let answers: string[] = [];
let limits: { resetsAt: number | null }[] = [];
let failures: string[] = [];

let n = 100;
const dm = (text: string, over: Json = {}): Json => ({
  channel: 'D_ALEX',
  channel_type: 'im',
  ts: `${(n += 1)}.0001`,
  user: 'U_ALEX',
  text,
  ...over,
});
const inChannel = (text: string, over: Json = {}): Json => ({
  channel: PICKED,
  channel_type: 'channel',
  ts: `${(n += 1)}.0002`,
  user: 'U_ALEX',
  text,
  ...over,
});

const hear = (ev: Json): Promise<void> => receive(routing.route, ev, false);
const pending = (): string[] => Object.keys(reply.record().pending);
const events = (kind: string) =>
  COMP.db
    .select()
    .from(eventsTable)
    .all()
    .filter((e) => e.kind === kind);

// The conversations that went quiet are handled, as the pass does every few seconds.
async function settle(): Promise<void> {
  for (const p of Object.values(reply.record().pending)) p.last = 0;
  vacation.tick();
  await settled();
}

function theTask(): Task {
  const task = Object.values(state.tasks).find(reply.isVacation);
  if (!task) throw new Error('no vacation task was started');
  return task;
}

const sentTo = (channel: string): Json[] => bot.messages.filter((m) => m.channel === channel);

// --- scope ----------------------------------------------------------------------------------------------------------

test('a direct message, a group message and a mention in a picked channel are taken in', async () => {
  on();
  await hear(dm('are you around?'));
  await hear(dm('who has the keys?', { channel: 'G_GROUP', channel_type: 'mpim', user: 'U_ALI' }));
  await hear(inChannel(`<@${OWNER}> can you review?`, { user: 'U_ALI' }));
  expect(pending()).toHaveLength(3);
});

test('a reply to the person in a thread they wrote in is taken in; one in a thread they are not in is not', async () => {
  on();
  user.rootUser = OWNER;
  await hear(inChannel('and the second one?', { thread_ts: '50.0001' }));
  expect(pending()).toHaveLength(1);
  vacation.forgetThreads();
  user.rootUser = 'U_NOBODY';
  await hear(inChannel('and the third one?', { thread_ts: '60.0001' }));
  expect(pending()).toHaveLength(1);
});

test('a plain channel message, a bot, the person themselves and an @here are not', async () => {
  on();
  await hear(inChannel('lunch?'));
  await hear(inChannel('<!here> standup', { user: 'U_ALI' }));
  await hear(dm('automated hello', { bot_id: 'B1' }));
  await hear(dm('I wrote this', { user: OWNER }));
  expect(pending()).toEqual([]);
  expect(events('vacation_skipped')).toEqual([]);
});

test('nothing is taken in while vacation mode is off', async () => {
  setSettings({ vacation: false });
  await hear(dm('are you around?'));
  expect(pending()).toEqual([]);
});

test('a message outside the chosen places is noted as left alone and never answered', async () => {
  on({ vacation_places: ['dms'] });
  await hear(inChannel(`<@${OWNER}> can you review?`, { user: 'U_ALI' }));
  expect(pending()).toEqual([]);
  expect(events('vacation_skipped')).toHaveLength(1);
  expect(events('vacation_skipped')[0]?.detail).toContain('outside the places you chose');
  on({ vacation_places: [PICKED] });
  await hear(dm('are you around?'));
  expect(pending()).toEqual([]);
  expect(events('vacation_skipped')).toHaveLength(2);
});

test('the person writing in a conversation clears what waited there', async () => {
  on();
  await hear(dm('are you around?'));
  expect(pending()).toHaveLength(1);
  await hear(dm('yes, here', { user: OWNER }));
  expect(pending()).toEqual([]);
});

// --- the turn -------------------------------------------------------------------------------------------------------

async function aMessageFromAlex(text = 'are you around on Monday?'): Promise<Task> {
  await hear(dm(text));
  await settle();
  return theTask();
}

test('a message that went quiet starts one case, with the head card and Stop in the owner DM', async () => {
  on({ vacation_note: 'Back Monday. Urgent things go to Jo.' });
  const task = await aMessageFromAlex();
  expect(task.audit?.via).toBe('vacation mode');
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain('Back Monday. Urgent things go to Jo.');
  expect(prompts[0]).toContain('are you around on Monday?');
  expect(bot.actions()).toContainEqual(['errand_stop']);
  expect(sentTo('D_OWNER').some((m) => JSON.stringify(m).includes('wrote to you'))).toBe(true);
  expect(events('vacation_seen')).toHaveLength(1);
});

test('the turn searches the persons own earlier words, and never puts another conversations name in the prompt', async () => {
  on();
  user.found = [
    { text: 'Usually I say: check the runbook first.', channel: { id: 'C_ELSEWHERE' } },
    { text: 'same conversation, skipped', channel: { id: 'D_ALEX_OWNER' } },
  ];
  await aMessageFromAlex('where is the runbook for deploys?');
  expect(user.searches[0]).toBe(`from:<@${OWNER}> in:<@U_ALEX>`);
  expect(user.searches.some((q) => q.startsWith(`from:<@${OWNER}> `) && q.includes('runbook'))).toBe(true);
  expect(prompts[0]).toContain('check the runbook first');
  expect(prompts[0]).not.toContain('C_ELSEWHERE');
  expect(prompts[0]).not.toContain('elsewhere');
});

test('a reply that finds no past words, or a failing search, still drafts', async () => {
  on();
  spyOn(user.search, 'messages').mockRejectedValue(new Error('missing_scope'));
  await aMessageFromAlex();
  expect(prompts).toHaveLength(1);
});

test('the person already answered: left alone, nothing started', async () => {
  on();
  spyOn(user.conversations, 'history').mockResolvedValue({
    ok: true,
    messages: [{ user: OWNER, ts: '9999999999.0001' }],
  });
  await hear(dm('are you around?'));
  await settle();
  expect(prompts).toEqual([]);
  expect(events('vacation_skipped')[0]?.detail).toContain('you already answered');
});

test('turned off before the turn starts: left alone', async () => {
  on();
  await hear(dm('are you around?'));
  setSettings({ vacation: false });
  await settle();
  expect(prompts).toEqual([]);
  expect(events('vacation_skipped')[0]?.detail).toContain('turned off');
});

// --- what the agent says --------------------------------------------------------------------------------------------

const say = (text: string, over: Json = {}): Json => ({ type: 'message', to: 'Alex', text, ...over });

// The agent hands in a draft; the advisor looks at it on the next pass(es).
async function draft(task: Task, text: string, over: Json = {}): Promise<void> {
  await agentSends(task, [say(text, over)]);
  await review();
}

async function review(): Promise<void> {
  vacation.tick();
  await settled();
}

const verdict = (v: string, extra: Json = {}): string => JSON.stringify({ verdict: v, why: 'because', ...extra });

test('a draft is read by the advisor on the deep tier before anything goes; approved, it goes marked, and the person is told', async () => {
  on();
  const task = await aMessageFromAlex('can you confirm Monday?');
  await agentSends(task, [say('Back on Monday, I will answer then.', { details: 'only says they are away' })]);
  expect(sentTo('D_U_ALEX')).toEqual([]); // nothing goes before the advisor has looked
  await review();
  expect(advised).toHaveLength(1);
  expect(advice[0]).toEqual(['deep', 'highest']);
  expect(advised[0]).toContain('Back on Monday, I will answer then.');
  expect(advised[0]).toContain('can you confirm Monday?');
  expect(advised[0]).toContain('only says they are away');
  const out = sentTo('D_U_ALEX');
  expect(out).toHaveLength(1);
  expect(String(out[0]?.text).startsWith(`${VACATION_MARKER} On Sam's behalf while they're away:`)).toBe(true);
  expect(JSON.stringify(out[0])).toContain('Back on Monday, I will answer then.');
  const item = ledger.items(task).find((i) => i.kind === 'message');
  expect(item?.state).toBe('sent');
  expect(item?.history.some(([, , note]) => note.startsWith(reply.AUTO_NOTE))).toBe(true);
  expect(events('vacation_sent')).toHaveLength(1);
  const told = JSON.stringify(sentTo('D_OWNER'));
  expect(told).toContain('Replied for you');
  expect(told).toContain('Advisor: approved at the first look');
  // the draft and what the advisor said stay in the case
  expect(JSON.stringify(sentTo('D_OWNER'))).toContain('Advisor review');
  expect(ledger.items(task).some((i) => i.kind === 'final' && (i.text ?? '').includes('Advisor review'))).toBe(true);
  expect(bot.actions()).not.toContainEqual(['reply_send', 'reply_skip']);
});

test('a draft the advisor rewrites is looked at again, and the rewrite is what goes', async () => {
  on();
  const task = await aMessageFromAlex();
  answers.push(verdict('revise', { text: 'Sam is away, I will pass this on.' }), verdict('approve'));
  await draft(task, 'Yes, I approve the budget.', { safe: false });
  expect(advised).toHaveLength(2);
  expect(advised[0]).toContain('NOT sure');
  expect(advised[1]).toContain('Sam is away, I will pass this on.');
  expect(advised[1]).toContain('look 2 of 2');
  expect(JSON.stringify(sentTo('D_U_ALEX'))).toContain('Sam is away, I will pass this on.');
  expect(JSON.stringify(sentTo('D_U_ALEX'))).not.toContain('approve the budget');
  expect(JSON.stringify(sentTo('D_OWNER'))).toContain('approved at look 2, after 1 revision');
});

// --- what only the person may answer ----------------------------------------------------------------------------------

const HOLDING = "Sam is away until Dec 20. I've passed this to them and they'll get back to you.";
const DRAFT = 'Yes, go ahead and sign it.';
const waitingRow = (task: Task) => decisions.rows().find((r) => r.task === keyOf(task) && r.state === 'waiting');

// A contract question the advisor escalates: the sender got the holding reply, and the person is asked.
async function aContractQuestion(): Promise<Task> {
  on({ vacation_until: new Date(Date.UTC(2030, 11, 20, 12)).toISOString() });
  const task = await aMessageFromAlex('can you sign the contract?');
  answers.push(verdict('escalate', { why: 'a contract only they can sign' }));
  await draft(task, DRAFT);
  return task;
}

test('a matter only the person can answer: the sender gets a holding reply, the person is asked in Slack and Needs you', async () => {
  const task = await aContractQuestion();
  expect(advised).toHaveLength(1);
  // the sender: the holding reply, nothing of the matter or the draft
  const out = sentTo('D_U_ALEX');
  expect(out).toHaveLength(1);
  const body = JSON.stringify(out[0]);
  expect(body).toContain(HOLDING);
  expect(body).not.toContain('go ahead and sign');
  expect(String(out[0]?.text).startsWith(VACATION_MARKER)).toBe(true);
  expect(events('vacation_holding')).toHaveLength(1);
  expect(events('vacation_sent')).toEqual([]);
  // Slack: who, where, what was asked, the draft, why, and the three buttons
  const card = JSON.stringify(sentTo('D_OWNER').filter((m) => JSON.stringify(m).includes('only you can give')));
  expect(card).toContain('Alex');
  expect(card).toContain('in a direct message');
  expect(card).toContain('can you sign the contract?');
  expect(card).toContain('go ahead and sign it.');
  expect(card).toContain('a contract only they can sign');
  expect(card).toContain('Send as is');
  expect(card).toContain('Edit');
  expect(card).toContain("Don't reply");
  expect(bot.actions()).toContainEqual(['reply_send', 'reply_edit', 'reply_skip']);
  // Needs you: the same item with the same actions
  const row = waitingRow(task);
  expect(row).toMatchObject({ kind: 'reply', yes: 'Send as is', no: "Don't reply", change: true });
  expect(row?.body).toContain('go ahead and sign it.');
  expect(ledger.items(task).find((i) => i.kind === 'message')?.state).toBe('awaiting_owner');
  // the case keeps the draft and what the advisor said; the person is pointed to it
  expect(ledger.items(task).some((i) => i.kind === 'final' && (i.text ?? '').includes('go ahead and sign it.'))).toBe(
    true,
  );
  expect(JSON.stringify(sentTo('D_OWNER'))).toContain('Your answer is needed for Alex');
  // a second message in that conversation is not asked again
  prompts = [];
  await hear(dm('hello?'));
  await settle();
  expect(prompts).toEqual([]);
  expect(sentTo('D_U_ALEX')).toHaveLength(1);
});

test('Send as is in Slack sends the real reply in the same place, marked, and resolves Needs you too', async () => {
  const task = await aContractQuestion();
  await click('reply_send');
  const out = sentTo('D_U_ALEX');
  expect(out).toHaveLength(2);
  expect(String(out[1]?.text).startsWith(`${VACATION_MARKER} On Sam's behalf while they're away:`)).toBe(true);
  expect(JSON.stringify(out[1])).toContain(DRAFT);
  expect(ledger.items(task).find((i) => i.kind === 'message')?.state).toBe('sent');
  expect(events('vacation_sent')).toHaveLength(1);
  expect(waitingRow(task)).toBeUndefined();
});

test('Send as is in Needs you sends the same reply and the Slack card is settled', async () => {
  const task = await aContractQuestion();
  const row = waitingRow(task);
  await decisions.answer(row?.id ?? '', true);
  await settled();
  expect(JSON.stringify(sentTo('D_U_ALEX')[1])).toContain(DRAFT);
  expect(ledger.items(task).find((i) => i.kind === 'message')?.state).toBe('sent');
  expect(JSON.stringify(bot.updates)).toContain('Sent to Alex');
});

test("Don't reply in Slack sends nothing more, notes it, and clears Needs you", async () => {
  const task = await aContractQuestion();
  await click('reply_skip');
  expect(sentTo('D_U_ALEX')).toHaveLength(1);
  expect(ledger.items(task).find((i) => i.kind === 'message')?.state).toBe('rejected');
  expect(events('vacation_skipped').some((e) => e.detail?.includes('you chose not to reply'))).toBe(true);
  expect(waitingRow(task)).toBeUndefined();
});

test("Don't reply in Needs you does the same", async () => {
  const task = await aContractQuestion();
  await decisions.answer(waitingRow(task)?.id ?? '', false);
  await settled();
  expect(sentTo('D_U_ALEX')).toHaveLength(1);
  expect(ledger.items(task).find((i) => i.kind === 'message')?.state).toBe('rejected');
});

test('Edit in Slack: the next message the person writes in the case is the reply that goes', async () => {
  const task = await aContractQuestion();
  await click('reply_edit');
  expect(reply.editing(task)).not.toBe('');
  expect(JSON.stringify(sentTo('D_OWNER'))).toContain('Reply here with what to send');
  expect(sentTo('D_U_ALEX')).toHaveLength(1); // Edit alone sends nothing
  await receive(
    routing.route,
    {
      channel: 'D_OWNER',
      channel_type: 'im',
      ts: '900.0001',
      thread_ts: task.thread_ts,
      user: OWNER,
      text: 'I will sign on Friday.',
    },
    false,
  );
  const out = sentTo('D_U_ALEX');
  expect(out).toHaveLength(2);
  expect(JSON.stringify(out[1])).toContain('I will sign on Friday.');
  expect(JSON.stringify(out[1])).not.toContain(DRAFT);
  expect(String(out[1]?.text).startsWith(VACATION_MARKER)).toBe(true);
  expect(reply.editing(task)).toBe('');
  expect(ledger.items(task).find((i) => i.kind === 'message')?.state).toBe('sent');
  expect(waitingRow(task)).toBeUndefined();
});

test('Edit in Needs you: the text is the reply that goes, instead of the draft', async () => {
  const task = await aContractQuestion();
  await decisions.change(waitingRow(task)?.id ?? '', 'Friday works for me.');
  await settled();
  const out = sentTo('D_U_ALEX');
  expect(out).toHaveLength(2);
  expect(JSON.stringify(out[1])).toContain('Friday works for me.');
  expect(JSON.stringify(out[1])).not.toContain(DRAFT);
  expect(ledger.items(task).find((i) => i.kind === 'message')?.state).toBe('sent');
});

test('after one revision the advisor must approve: otherwise the person is asked, with the advisors latest draft', async () => {
  on({ vacation_until: new Date(Date.UTC(2030, 11, 20, 12)).toISOString() });
  const task = await aMessageFromAlex();
  answers.push(verdict('revise', { text: 'one' }), verdict('revise', { text: 'two' }));
  await draft(task, 'Maybe.');
  expect(advised).toHaveLength(2);
  expect(JSON.stringify(sentTo('D_U_ALEX'))).toContain(HOLDING);
  expect(JSON.stringify(sentTo('D_U_ALEX'))).not.toContain('two');
  expect(waitingRow(task)?.body).toContain('two');
  expect(events('vacation_holding')).toHaveLength(1);
});

test('an approval of words the code refuses is not an approval: the person is asked', async () => {
  on();
  const task = await aMessageFromAlex();
  await draft(task, 'See <#C0123ABC|secret-room> for details.');
  expect(advised[0]).toContain('points at another conversation');
  expect(JSON.stringify(sentTo('D_U_ALEX'))).not.toContain('secret-room');
  expect(JSON.stringify(sentTo('D_U_ALEX'))).toContain("I've passed this to them");
  expect(waitingRow(task)).toBeDefined();
});

test('an answer with no verdict in it counts as a look; two of them ask the person', async () => {
  on();
  const task = await aMessageFromAlex();
  answers.push('Looks fine to me!', 'still no JSON');
  await draft(task, 'Fine.');
  expect(advised).toHaveLength(2);
  expect(JSON.stringify(sentTo('D_U_ALEX'))).toContain("I've passed this to them");
  expect(waitingRow(task)).toBeDefined();
});

test('merely not being sure is no reason to ask: an uncertain but harmless draft is sent after approval', async () => {
  on();
  const task = await aMessageFromAlex('which room is the standup in?');
  await draft(task, 'I think it is the usual room; Sam will confirm when back.', {
    safe: false,
    details: 'not sure which room',
  });
  expect(advised[0]).toContain('NOT sure');
  expect(sentTo('D_U_ALEX')).toHaveLength(1);
  expect(waitingRow(task)).toBeUndefined();
  expect(events('vacation_holding')).toEqual([]);
});

test('the advisor is told to get a reply out, and to escalate only what the person alone can answer', async () => {
  on();
  const task = await aMessageFromAlex('which room is the standup in?');
  await draft(task, 'Back Monday.');
  const p = advised[0] ?? '';
  expect(p).toContain('wants to be off the loop');
  expect(p).toContain('Not knowing, or missing information, is NOT a reason');
  expect(p).toContain('money, contracts, hiring or HR');
  expect(p).toContain('a security incident');
  expect(p).toContain('a personal or private matter');
  expect(p).toContain('"verdict": "escalate"');
  expect(prompts[0]).toContain('do your best to get Alex a useful reply');
  expect(prompts[0]).toContain('Merely not being sure is no reason to hold back a reply');
});

test('out of usage: the look waits for the reset and the reply goes after it, never failing', async () => {
  on();
  const task = await aMessageFromAlex();
  const reset = Date.now() + 3 * 3_600_000;
  limits.push({ resetsAt: reset });
  await draft(task, 'Back on Monday.');
  expect(advised).toHaveLength(1);
  expect(sentTo('D_U_ALEX')).toEqual([]);
  expect(events('vacation_failed')).toEqual([]);
  expect(Object.values(reply.record().reviews ?? {})[0]?.notBefore).toBe(reset + 60_000);
  expect(JSON.stringify(sentTo('D_OWNER'))).toContain('Out of usage');
  await review(); // not yet: no second call
  expect(advised).toHaveLength(1);
  setSystemTime(new Date(reset + 61_000));
  await review();
  expect(advised).toHaveLength(2);
  expect(sentTo('D_U_ALEX')).toHaveLength(1);
  expect(ledger.items(task).find((i) => i.kind === 'message')?.state).toBe('sent');
});

test('a limit that names no reset is tried again later; a look the agent could not make is tried again, then the person is asked', async () => {
  on();
  const task = await aMessageFromAlex();
  limits.push({ resetsAt: null });
  await draft(task, 'Back Monday.');
  expect(Object.values(reply.record().reviews ?? {})[0]?.notBefore).toBeGreaterThan(Date.now() + 14 * 60_000);
  setSystemTime(new Date(Date.now() + 20 * 60_000));
  failures.push(...Array.from({ length: 8 }, () => 'the agent is away'));
  for (let i = 0; i < 8; i++) {
    setSystemTime(new Date(Date.now() + 3 * 60_000));
    await review();
  }
  expect(JSON.stringify(sentTo('D_U_ALEX'))).toContain("I've passed this to them and they'll get back to you.");
  expect(events('vacation_holding')).toHaveLength(1);
  expect(waitingRow(task)).toBeDefined();
});

test('a review survives a restart: the record carries it, and the same draft is not a second review', async () => {
  on();
  const task = await aMessageFromAlex();
  limits.push({ resetsAt: Date.now() + 3_600_000 });
  await draft(task, 'Back Monday.');
  const [k] = Object.keys(reply.record().reviews ?? {});
  expect(k).toBeDefined();
  const item = ledger.items(task).find((i) => i.kind === 'message');
  if (item) reply.begin(task, item); // the restart takes the received item up once more
  expect(Object.keys(reply.record().reviews ?? {})).toEqual([k ?? '']);
  expect(item?.state).toBe('received');
});

test('a message whose chat cannot start for the usage limit waits for the reset and is taken up again, never failing', async () => {
  on();
  const reset = Date.now() + 2 * 3_600_000;
  const started = spyOn(t3, 'startThread');
  started.mockResolvedValueOnce([null, 'usage limit', reset]);
  await hear(dm('are you around?'));
  await settle();
  expect(events('vacation_failed')).toEqual([]);
  expect(Object.values(state.tasks).filter(reply.isVacation)).toEqual([]);
  expect(pending()).toHaveLength(1);
  expect(sentTo('D_OWNER').some((m) => JSON.stringify(m).includes('wrote to you'))).toBe(true); // the head posted, then deleted
  started.mockResolvedValue(['T_VAC', '']);
  vacation.tick(); // the reset is hours away: nothing is taken up
  await settled();
  expect(Object.values(state.tasks).filter(reply.isVacation)).toEqual([]);
  setSystemTime(new Date(reset + 60_000 + VACATION_BATCH_MS + 1000));
  vacation.tick();
  await settled();
  expect(Object.values(state.tasks).filter(reply.isVacation)).toHaveLength(1);
});

test('a second draft for one message is refused, and none goes after the first', async () => {
  on();
  const task = await aMessageFromAlex();
  await agentSends(task, [say('Back Monday.'), say('Also, hello.')]);
  await review();
  expect(sentTo('D_U_ALEX')).toHaveLength(1);
  const states = ledger
    .items(task)
    .filter((i) => i.kind === 'message')
    .map((i) => i.state);
  expect(states).toEqual(['sent', 'refused']);
});

test('the persons rules stop a reply whatever the advisor says: a sender outside the team gets nothing', async () => {
  on();
  const task = await aMessageFromAlex();
  spyOn(bot.users, 'info').mockResolvedValue({ ok: true, user: { id: 'U_ALEX', is_restricted: true } });
  await draft(task, 'Fine.');
  expect(advised).toEqual([]);
  expect(sentTo('D_U_ALEX')).toEqual([]);
  expect(ledger.items(task).find((i) => i.kind === 'message')?.state).toBe('refused');
  expect(events('vacation_skipped').some((e) => e.detail?.includes('outside the team'))).toBe(true);
});

test('vacation mode turned off before the advisor looked: nothing goes', async () => {
  on();
  const task = await aMessageFromAlex();
  await agentSends(task, [say('Back Monday.')]);
  setSettings({ vacation: false });
  await review();
  expect(sentTo('D_U_ALEX')).toEqual([]);
  expect(ledger.items(task).find((i) => i.kind === 'message')?.state).toBe('refused');
});

test('files on a draft never go: the text does', async () => {
  on();
  const task = await aMessageFromAlex();
  await draft(task, 'Back Monday.', { files: ['inv.pdf'] });
  expect(sentTo('D_U_ALEX')).toHaveLength(1);
});

// --- the cheap first look and the full process -----------------------------------------------------------------------------

test('every message first gets a cheap look on the quick tier: small, and nothing but the message', async () => {
  on({ vacation_note: 'Urgent things go to Jo.' });
  await aMessageFromAlex('can you confirm the date?');
  expect(looked).toHaveLength(1);
  expect(looked[0]?.[1]).toBe('lowest');
  expect(String(looked[0]?.[0])).toContain('can you confirm the date?');
  expect(String(looked[0]?.[0])).not.toContain('Urgent things go to Jo.'); // no notes, no conversation
  expect(String(looked[0]?.[0]).length).toBeLessThan(1500);
});

test('a substantive message gets the full process: the persons history, a standard-tier draft, the deep-tier advisor', async () => {
  on();
  const task = await aMessageFromAlex('where is the runbook for deploys?');
  expect(user.searches.length).toBeGreaterThan(1);
  expect(startedOn).toEqual(['standard']);
  await draft(task, 'The runbook is in the wiki.');
  expect(advice[0]).toEqual(['deep', 'highest']);
  expect(sentTo('D_U_ALEX')).toHaveLength(1);
  // the case shows which tier did what
  const note = ledger.items(task).find((i) => i.kind === 'final')?.text ?? '';
  expect(note).toContain('first look: quick tier (not trivial)');
  expect(note).toContain('draft: standard tier');
  expect(note).toContain('advisor: deep tier, 1 look');
});

test('a message with no usable first look gets the full process', async () => {
  on();
  firstLooks.push('I am not sure!');
  await aMessageFromAlex('can you confirm Monday?');
  expect(startedOn).toEqual(['standard']);
});

test('a trivial message is answered with the away note: no draft turn, no history search, no advisor', async () => {
  on({ vacation_until: new Date(Date.UTC(2030, 11, 20, 12)).toISOString(), vacation_note: 'Urgent things go to Jo.' });
  firstLooks.push('{"trivial": true, "why": "a greeting"}');
  await hear(dm('hi, are you around?'));
  await settle();
  expect(startedOn).toEqual([]);
  expect(user.searches).toEqual([]);
  expect(advised).toEqual([]);
  const out = sentTo('D_U_ALEX');
  expect(out).toHaveLength(1);
  expect(String(out[0]?.text).startsWith(`${VACATION_MARKER} On Sam's behalf while they're away:`)).toBe(true);
  expect(JSON.stringify(out[0])).toContain(
    'Sam is away until Dec 20 and will see this when back. Urgent things go to Jo.',
  );
  const task = theTask();
  expect(ledger.items(task).find((i) => i.kind === 'message')?.state).toBe('sent');
  expect(events('vacation_seen')).toHaveLength(1);
  expect(events('vacation_sent')).toHaveLength(1);
  const note = ledger.items(task).find((i) => i.kind === 'final')?.text ?? '';
  expect(note).toContain('first look: quick tier (trivial)');
  expect(note).toContain('draft: none');
  expect(note).toContain('advisor: none');
  expect(JSON.stringify(sentTo('D_OWNER'))).toContain('Replied for you');
  expect(waitingRow(task)).toBeUndefined();
});

test("a trivial message is still held to the person's rules: a sender outside the team gets nothing", async () => {
  on();
  firstLooks.push('{"trivial": true}');
  spyOn(bot.users, 'info').mockResolvedValue({ ok: true, user: { id: 'U_ALEX', is_restricted: true } });
  await hear(dm('thanks!'));
  await settle();
  expect(sentTo('D_U_ALEX')).toEqual([]);
  expect(events('vacation_skipped').some((e) => e.detail?.includes('outside the team'))).toBe(true);
});

test('out of usage at the first look: the message waits for the reset and is looked at then, never failing', async () => {
  on();
  const reset = Date.now() + 2 * 3_600_000;
  firstLimits.push({ resetsAt: reset });
  await hear(dm('are you around?'));
  await settle();
  expect(events('vacation_failed')).toEqual([]);
  expect(pending()).toHaveLength(1);
  expect(prompts).toEqual([]);
  vacation.tick(); // the reset is hours away
  await settled();
  expect(prompts).toEqual([]);
  setSystemTime(new Date(reset + 60_000 + 1000));
  vacation.tick();
  await settled();
  expect(prompts).toHaveLength(1);
});

test('messages from one person in a burst are one conversation, answered once', async () => {
  on();
  await hear(inChannel(`<@${OWNER}> can you review the deploy?`, { user: 'U_ALI', ts: '810.0002' }));
  await hear(inChannel(`<@${OWNER}> also the config change`, { user: 'U_ALI', ts: '811.0002' }));
  await hear(inChannel(`<@${OWNER}> and the docs`, { user: 'U_ALEX', ts: '812.0002' })); // someone else: another conversation
  expect(pending()).toHaveLength(2);
  vacation.tick(); // not quiet yet: nothing starts
  await settled();
  expect(prompts).toEqual([]);
  setSystemTime(new Date(Date.now() + VACATION_BATCH_MS + 1000));
  vacation.tick();
  await settled();
  expect(prompts).toHaveLength(2);
  const both = prompts.find((p) => p.includes('review the deploy')) ?? '';
  expect(both).toContain('also the config change');
  expect(both).not.toContain('and the docs');
  expect(looked).toHaveLength(2); // one first look each, not one per message
});

// --- a message to the companion itself ---------------------------------------------------------------------------------------

const TAG = (): string => `<@${slack().botUser()}>`;
const tagged = (text: string, over: Json = {}): Json =>
  inChannel(`${TAG()} ${text}`, { channel: 'C_ELSEWHERE', ...over });

test('a person who may not give work tags the companion in any channel: a message for the person, places or not', async () => {
  on({ vacation_places: ['dms'] }); // C_ELSEWHERE is not picked
  await receive(routing.route, tagged('can you check the deploy?', { ts: '820.0002' }), true);
  expect(pending()).toHaveLength(1);
  expect(events('vacation_skipped')).toEqual([]);
  await settle();
  const task = theTask();
  expect(prompts[0]).toContain('can you check the deploy?');
  expect(prompts[0]).not.toContain(TAG());
  await draft(task, 'I will look at it on Monday.');
  const there = sentTo('C_ELSEWHERE').filter((m) => JSON.stringify(m).includes('I will look at it on Monday.'));
  expect(there).toHaveLength(1);
  expect(there[0]?.['thread_ts']).toBe('820.0002');
  expect(String(there[0]?.text).startsWith(VACATION_MARKER)).toBe(true);
  expect(events('vacation_seen')[0]?.detail).toContain('"scope":"bot"');
});

test('the same message to the companion from an allowed person is a normal task, never the vacation process', async () => {
  on({ access: ['U_ALEX'] });
  await receive(routing.route, tagged('can you check the deploy?', { ts: '830.0002' }), true);
  await settle();
  expect(pending()).toEqual([]);
  expect(Object.values(state.tasks).filter(reply.isVacation)).toEqual([]);
  expect(Object.values(state.tasks).some((t) => t.party?.user === 'U_ALEX')).toBe(true);
  expect(looked).toEqual([]);
});

test('the person tagging the companion is always a normal task', async () => {
  on();
  await receive(routing.route, tagged('check the deploy', { ts: '840.0002', user: OWNER }), true);
  await settle();
  expect(pending()).toEqual([]);
  expect(Object.values(state.tasks).filter(reply.isVacation)).toEqual([]);
  expect(looked).toEqual([]);
  expect(Object.values(state.tasks)).toHaveLength(1);
});

test("a direct message to the companion from a person who may not give work is answered for the person; an allowed person's is a task", async () => {
  spyOn(requests, 'ownDm').mockImplementation((ch) => Promise.resolve(ch === 'D_LEAFY_ALEX' || ch === 'D_LEAFY_ALI'));
  on({ access: ['U_ALI'] });
  await hear(dm('can you help me with the release?', { channel: 'D_LEAFY_ALEX' }));
  expect(pending()).toHaveLength(1);
  await settle();
  const task = theTask();
  expect(prompts[0]).toContain('can you help me with the release?');
  await draft(task, 'I will pass this on.');
  expect(sentTo('D_U_ALEX')).toHaveLength(1);
  prompts = [];
  await hear(dm('and me?', { channel: 'D_LEAFY_ALI', user: 'U_ALI' }));
  expect(pending()).toEqual([]);
  expect(Object.values(state.tasks).filter(reply.isVacation)).toHaveLength(1); // still only the first
});

test('with vacation mode off, a tag of the companion is not the vacation process', async () => {
  setSettings({ vacation: false });
  await receive(routing.route, tagged('hello', { ts: '850.0002' }), true);
  expect(pending()).toEqual([]);
});

// --- rate limit -----------------------------------------------------------------------------------------------------

test('one reply per conversation per half hour', async () => {
  on();
  const task = await aMessageFromAlex();
  await draft(task, 'Back Monday.');
  expect(sentTo('D_U_ALEX')).toHaveLength(1);
  prompts = [];
  await hear(dm('and Tuesday?'));
  await settle();
  expect(prompts).toEqual([]);
  expect(events('vacation_skipped').some((e) => e.detail?.includes('answered a moment ago'))).toBe(true);
  // the gap over, the next message is answered again
  const conv = Object.keys(reply.record().replied)[0] ?? '';
  reply.record().replied[conv] = Date.now() - VACATION_REPLY_GAP_MS - 1;
  await hear(dm('and Wednesday?'));
  await settle();
  expect(prompts).toHaveLength(1);
});

// --- channels -------------------------------------------------------------------------------------------------------

test('a channel mention is answered in its thread by the companion, never in a direct message', async () => {
  on();
  await hear(inChannel(`<@${OWNER}> can you review the deploy?`, { ts: '700.0002' }));
  await settle();
  const task = theTask();
  await draft(task, 'I will look on Monday.');
  expect(sentTo('D_U_ALEX')).toEqual([]);
  const there = sentTo(PICKED).filter((m) => JSON.stringify(m).includes('I will look on Monday.'));
  expect(there).toHaveLength(1);
  expect(there[0]?.['thread_ts']).toBe('700.0002');
  expect(String(there[0]?.text).startsWith(VACATION_MARKER)).toBe(true);
});

test('a channel the companion cannot post in is never answered by direct message', async () => {
  on();
  await hear(inChannel(`<@${OWNER}> can you review?`, { ts: '710.0002' }));
  await settle();
  const task = theTask();
  const original = bot.chat.postMessage;
  bot.chat.postMessage = async (kw) => {
    if (kw.channel === PICKED) throw new Error('not_in_channel');
    return original(kw);
  };
  try {
    await draft(task, 'I will look on Monday.');
  } finally {
    bot.chat.postMessage = original;
  }
  expect(sentTo('D_U_ALEX')).toEqual([]);
  expect(events('vacation_failed')).toHaveLength(1);
});

// --- no leak --------------------------------------------------------------------------------------------------------

test('two conversations are two cases, each prompt holds only its own words', async () => {
  on();
  await hear(dm('the code word is tangerine', { user: 'U_ALEX' }));
  await hear(dm('the code word is walnut', { user: 'U_ALI', channel: 'G_ALI', channel_type: 'mpim', ts: '300.0001' }));
  await settle();
  expect(prompts).toHaveLength(2);
  const a = prompts.find((p) => p.includes('tangerine')) ?? '';
  const b = prompts.find((p) => p.includes('walnut')) ?? '';
  expect(a).toContain('tangerine');
  expect(a).not.toContain('walnut');
  expect(b).toContain('walnut');
  expect(b).not.toContain('tangerine');
});

// --- the end --------------------------------------------------------------------------------------------------------

test('it switches itself off at the end date and tells the person what came in', async () => {
  on({ vacation_until: IN_AN_HOUR() });
  await hear(dm('are you around?'));
  await settle();
  expect(reply.record().active).toBe(true);
  setSettings({ vacation: true, vacation_places: ['dms'], vacation_until: new Date(Date.now() - 1000).toISOString() });
  vacation.tick();
  await settled();
  expect(config.setting('vacation')).toBe(false);
  expect(reply.record().active).toBe(false);
  expect(sentTo('D_OWNER').some((m) => JSON.stringify(m).includes('While you were away'))).toBe(true);
});

// --- the switch -----------------------------------------------------------------------------------------------------

test('turning it on needs the Slack user token', () => {
  spyOn(chat, 'actsAsOwnerAnywhere').mockReturnValue(false);
  expect(vacation.refusal({ vacation: true })).toContain('Slack user token');
  expect(vacation.refusal({ vacation: false })).toBe('');
});

test('turning it on needs an end date ahead, somewhere to answer, and a channel the companion is in', () => {
  spyOn(chat, 'actsAsOwnerAnywhere').mockReturnValue(true);
  expect(vacation.refusal({ vacation: true })).toBe('');
  expect(vacation.refusal({ vacation: true, vacation_until: new Date(Date.now() - 1000).toISOString() })).toContain(
    'already passed',
  );
  expect(vacation.refusal({ vacation: true, vacation_places: [] })).toContain('Pick where');
  expect(vacation.refusal({ vacation: true, vacation_places: ['dms', 'C_ELSEWHERE'] })).toContain(
    'invite it there first',
  );
  expect(vacation.refusal({ vacation: true, vacation_places: ['C_GHOST'] })).toContain('does not know that channel');
  expect(vacation.refusal({ vacation: true, vacation_places: ['dms', PICKED] })).toBe('');
});

test('while it is on, a place cannot be changed to one the companion is not in', () => {
  spyOn(chat, 'actsAsOwnerAnywhere').mockReturnValue(true);
  on();
  expect(vacation.refusal({ vacation_places: ['C_ELSEWHERE'] })).toContain('invite it there first');
});
