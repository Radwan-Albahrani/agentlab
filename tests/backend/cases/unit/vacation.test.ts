import { OWNER, bot, click, fresh, receive, setSettings, user } from '#tests/backend/support/companion/harness.ts';
import { beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { VACATION_MARKER, VACATION_REPLY_GAP_MS } from '@agentlab/core/vacation-rules';
import { COMP, config } from '#tests/backend/support/companion/env.ts';
import { bridgeClient as t3 } from '#backend/src/features/chats/index.ts';
import { chat } from '#backend/src/features/channels/index.ts';
import { routing } from '#backend/src/features/companions/index.ts';
import * as vacation from '#backend/src/features/cases/utils/vacation.ts';
import * as reply from '#backend/src/features/cases/utils/vacation-reply.ts';
import { ledger, settled, state, type Json, type Task } from '#backend/src/features/tasks/index.ts';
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
  COMP.db.delete(eventsTable).run();
  await knowName(OWNER);
  await knowName('U_ALI');
  vacation.forgetThreads();
  prompts = [];
  user.rootUser = 'U_NOBODY'; // the person is in no thread, unless a test says so
  spyOn(t3, 'startThread').mockImplementation((_project, _title, prompt) => {
    prompts.push(prompt);
    return Promise.resolve(['T_VAC', '']);
  });
});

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

test('a safe reply goes at once, marked as written for the person, and the person is told', async () => {
  on();
  const task = await aMessageFromAlex();
  await agentSends(task, [say('Back on Monday, I will answer then.', { safe: true })]);
  const out = sentTo('D_U_ALEX');
  expect(out).toHaveLength(1);
  const text = String(out[0]?.text);
  const body = JSON.stringify(out[0]);
  expect(text.startsWith(`${VACATION_MARKER} On Sam's behalf while they're away:`)).toBe(true);
  expect(body).toContain('Back on Monday, I will answer then.');
  expect(ledger.items(task).at(-1)?.state).toBe('sent');
  expect(
    ledger
      .items(task)
      .at(-1)
      ?.history.some(([, , note]) => note.startsWith(reply.AUTO_NOTE)),
  ).toBe(true);
  expect(events('vacation_sent')).toHaveLength(1);
  expect(sentTo('D_OWNER').some((m) => JSON.stringify(m).includes('Replied for you'))).toBe(true);
});

test('a reply the agent is unsure of waits as a draft in Needs you and goes only with the persons OK, still marked', async () => {
  on();
  const task = await aMessageFromAlex();
  await agentSends(task, [say('Yes, I approve the budget.', { safe: false, details: 'a commitment' })]);
  expect(sentTo('D_U_ALEX')).toEqual([]);
  expect(bot.actions()).toContainEqual(['reply_send', 'reply_skip']);
  expect(events('vacation_waiting')).toHaveLength(1);
  expect(JSON.stringify(sentTo('D_OWNER'))).toContain('Vacation mode held this for you');
  await click('reply_send');
  const text = String(sentTo('D_U_ALEX')[0]?.text);
  const body = JSON.stringify(sentTo('D_U_ALEX')[0]);
  expect(text.startsWith(VACATION_MARKER)).toBe(true);
  expect(body).toContain('Yes, I approve the budget.');
});

test('a reply with no safe flag waits', async () => {
  on();
  const task = await aMessageFromAlex();
  await agentSends(task, [say('Sure.')]);
  expect(sentTo('D_U_ALEX')).toEqual([]);
  expect(bot.actions()).toContainEqual(['reply_send', 'reply_skip']);
});

test('the persons Skip leaves it alone and says so', async () => {
  on();
  const task = await aMessageFromAlex();
  await agentSends(task, [say('Yes.', { safe: false })]);
  await click('reply_skip');
  expect(sentTo('D_U_ALEX')).toEqual([]);
  expect(events('vacation_skipped').some((e) => e.detail?.includes('you chose not to send'))).toBe(true);
});

test('code checks hold back a reply the agent called safe', async () => {
  on();
  const task = await aMessageFromAlex();
  const item = (over: Json) => ({ ...ledger.items(task).find((i) => i.kind === 'in'), kind: 'message', ...over });
  const blocked = (over: Json) => reply.blocked(task, item({ safe: true, text: 'Fine.', ...over }) as never);
  expect(await blocked({})).toBe('');
  expect(await blocked({ safe: false })).not.toBe('');
  expect(await blocked({ text: 'x'.repeat(2000) })).toBe('it is long');
  expect(await blocked({ text: 'See <#C0123ABC|secret-room>' })).toBe('it points at another conversation');
  expect(await blocked({ text: 'See https://x.slack.com/archives/C1/p1' })).toBe('it points at another conversation');
  expect(await blocked({ files: ['inv.pdf'] })).toBe('it carries files');
  setSettings({ vacation: false });
  expect(await blocked({})).toBe('vacation mode ended before it could go');
});

test('a sender outside the team gets no unseen reply', async () => {
  on();
  const task = await aMessageFromAlex();
  spyOn(bot.users, 'info').mockResolvedValue({ ok: true, user: { id: 'U_ALEX', is_restricted: true } });
  const it = ledger.items(task).find((i) => i.kind === 'in');
  expect(await reply.blocked(task, { ...it, kind: 'message', safe: true, text: 'Fine.' } as never)).toBe(
    'the sender is outside the team',
  );
});

// --- rate limit -----------------------------------------------------------------------------------------------------

test('one reply per conversation per half hour', async () => {
  on();
  const task = await aMessageFromAlex();
  await agentSends(task, [say('Back Monday.', { safe: true })]);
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

test('a second reply on one message never goes unseen', async () => {
  on();
  const task = await aMessageFromAlex();
  await agentSends(task, [say('Back Monday.', { safe: true })]);
  await agentSends(task, [say('Also, hello.', { safe: true })]);
  expect(sentTo('D_U_ALEX')).toHaveLength(1);
  expect(bot.actions()).toContainEqual(['reply_send', 'reply_skip']);
});

// --- channels -------------------------------------------------------------------------------------------------------

test('a channel mention is answered in its thread by the companion, never in a direct message', async () => {
  on();
  await hear(inChannel(`<@${OWNER}> can you review the deploy?`, { ts: '700.0002' }));
  await settle();
  const task = theTask();
  await agentSends(task, [say('I will look on Monday.', { safe: true })]);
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
    await agentSends(task, [say('I will look on Monday.', { safe: true })]);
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
