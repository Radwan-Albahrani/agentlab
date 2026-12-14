// Vacation mode's daily digest: one short message the agent writes from the day's facts, the plain one when it cannot, no
// digest on an empty day, and the owner's reply in its thread kept as a note.
import { OWNER, bot, fresh, receive, setSettings } from '#tests/backend/support/companion/harness.ts';
import { beforeEach, expect, mock, setSystemTime, spyOn, test, type Mock } from 'bun:test';
import { COMP } from '#tests/backend/support/companion/env.ts';
import { bridgeClient as t3 } from '#backend/src/features/chats/index.ts';
import { routing } from '#backend/src/features/companions/index.ts';
import * as vacation from '#backend/src/features/cases/utils/vacation.ts';
import * as digest from '#backend/src/features/cases/utils/vacation-digest.ts';
import * as reply from '#backend/src/features/cases/utils/vacation-reply.ts';
import * as team from '#backend/src/features/cases/utils/vacation-team.ts';
import { digestPreview, keptNotes } from '#backend/src/features/companions/utils/vacation.ts';
import { ledger, settled, state, tasking, type Json, type Task } from '#backend/src/features/tasks/index.ts';
import { VACATION_EVENTS } from '@agentlab/core/vacation-rules';
import { agentSends, knowName } from '#tests/backend/support/companion/helpers-decisions.ts';
import { aSnapshot } from '#tests/backend/support/companion/helpers-tasks.ts';
import { events as eventsTable } from '@agentlab/platform/companion/tables';

const MON_10 = Date.parse('2026-12-14T10:00:00Z');
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const OWNER_DM = 'D_OWNER';
let prompts: string[] = [];
let startThread: Mock<typeof t3.startThread>;

function on(over: Json = {}): void {
  setSettings({
    vacation: true,
    vacation_team: ['U_SAM', 'U_LEE'],
    vacation_matters: 'The release on the 20th must not slip. Payments first.',
    github_people: [{ github: 'sam-dev', slack: 'U_SAM' }],
    ...over,
  });
  team.team().zones[OWNER] = 'UTC';
  reply.record().active = true;
  reply.record().digest = MON_10; // the mode began just now
}

beforeEach(async () => {
  mock.restore();
  await fresh();
  setSystemTime(new Date(MON_10));
  delete state.vacation;
  state.pulls = [];
  COMP.db.delete(eventsTable).run();
  for (const id of [OWNER, 'U_SAM', 'U_LEE']) await knowName(id);
  prompts = [];
  startThread = spyOn(t3, 'startThread').mockImplementation((_project, _title, prompt) => {
    prompts.push(prompt);
    return Promise.resolve(['T_DIGEST', '']);
  });
});

const events = (kind: string) =>
  COMP.db
    .select()
    .from(eventsTable)
    .all()
    .filter((e) => e.kind === kind);
const toOwner = (): string[] => bot.messages.filter((m) => m['channel'] === OWNER_DM).map((m) => JSON.stringify(m));
const theDigestTask = (): Task => {
  const task = Object.values(state.tasks).find(digest.isDigest);
  if (!task) throw new Error('no digest turn was started');
  return task;
};

// What happens to one sender's conversation, as the events of the mode record it (kind, and where it leaves the conversation).
const SEEN = [VACATION_EVENTS.seen, 'seen'] as const;
const SENT = [VACATION_EVENTS.sent, 'answered'] as const;
const NOTHING = [VACATION_EVENTS.skipped, 'quiet'] as const;
const held = (line: string) => [VACATION_EVENTS.holding, 'held', line] as const;
const failed = (line: string) => [VACATION_EVENTS.failed, 'failed', line] as const;
type Step = readonly [string, reply.Outcome, string?];
function happen(user: string, conv: string, ...steps: readonly Step[]): void {
  for (const [kind, outcome, line = ''] of steps)
    reply.event(kind, `${user} ${outcome}`, {}, { user, conv, outcome, line });
}

// A day's raw material: what two looks reported (the same thing twice), a reminder that went out, five conversations (one
// answered after several messages, a hold the owner answered, a hold still open, a thanks, a reply that could not go),
// a review stop and the team's counts.
function aDay(): void {
  const t = team.team();
  t.report = ['Sam: merged the retry PR', 'Lee: blocked on the API key', 'sam: merged the retry PR'];
  t.reminded = [
    { to: 'Lee', text: 'The API key is blocking the release', matters: 'The release on the 20th must not slip' },
  ];
  // wrote three times, two replies went, a later thanks needed none: one conversation, answered
  happen('U_ALEX', 'D1 dm', SEEN, SENT, SENT, NOTHING);
  // held for the owner, who answered it: answered, and no longer Needs you
  happen('U_SAM', 'D2 dm', SEEN, held('Sam: a pay question only you can answer'), SENT);
  // held and still open
  happen('U_PAT', 'D3 dm', SEEN, held('Pat: a contract question only you can answer'));
  // a thanks: nothing to say
  happen('U_KIM', 'D4 dm', SEEN, NOTHING);
  // a reply that could not go
  happen('U_LEE', 'D5 dm', SEEN, failed('Lee: the reply could not be sent (the channel is closed)'));
  reply.event(VACATION_EVENTS.reviews, 'Dev asked to stop reviews');
  Object.assign(reply.record().stats, { vacation_team_nudged: 1, vacation_team_held: 2 });
}

// The turn of the digest ends as T3 shows it ended.
async function end(task: Task, status = 'completed'): Promise<void> {
  await tasking.finishTurn(task, { ...aSnapshot(status), last_done: null, asked: [] });
  await settled();
}

// --- what the agent is given, and what the owner gets ---------------------------------------------------------------------

test("the digest turn is given the day's reports, reminders, held replies, counts, goals and notes; its one message goes to the owner with the counts line", async () => {
  on();
  reply.record().notes = [{ at: MON_10, text: 'Docs can wait until after the release' }];
  aDay();
  await digest.write('daily');
  expect(startThread).toHaveBeenCalledTimes(1);
  const asked = prompts[0] ?? '';
  expect(asked).toContain('Sam: merged the retry PR');
  expect(asked).toContain('Lee: blocked on the API key');
  expect(asked).toContain('Lee: The API key is blocking the release [The release on the 20th must not slip]');
  expect(asked).toContain('2 more were held back');
  expect(asked).toContain('Pat: a contract question only you can answer');
  expect(asked).not.toContain('Sam: a pay question'); // answered since: no longer open on the owner
  expect(asked).toContain('The release on the 20th must not slip. Payments first.');
  expect(asked).toContain('Docs can wait until after the release');
  expect(asked).toContain('**Done**');
  expect(asked).toContain('**Reminded**');
  expect(asked).toContain('**Toward your goals**');
  expect(asked).toContain('**Needs you**');
  expect(asked).toContain('"to": "digest"');
  // the day is taken: what happens now counts toward the next digest
  expect(team.team().report).toEqual([]);
  expect(team.team().reminded).toEqual([]);
  // the resolved conversations start over; the hold still waiting on the owner stays
  expect(reply.record().chats).toEqual({
    'U_PAT D3 dm': {
      replied: false,
      quiet: false,
      open: { kind: 'held', line: 'Pat: a contract question only you can answer' },
    },
  });
  expect(reply.record().stats).toEqual({});
  expect(toOwner()).toEqual([]); // nothing is posted before the agent writes it

  const task = theDigestTask();
  await agentSends(task, [
    { type: 'message', to: 'digest', text: '**Done**\n- Sam: merged #12\n\n**Toward your goals**\n- Release: at risk' },
  ]);
  const posted = toOwner();
  expect(posted).toHaveLength(1);
  expect(posted[0]).toContain('Vacation mode, the last day');
  expect(posted[0]).toContain('Sam: merged #12');
  expect(posted[0]).toContain(
    '**Replies:** 5 conversations · 2 answered for you · 1 waiting on you · 1 needed no reply · 1 could not be sent · ' +
      '1 asked to stop or pause my reviews (done, not for you)',
  );
  expect(posted[0]).toContain('Reply here to leave a note');
  expect(ledger.items(task).at(-1)?.state).toBe('sent');
  expect(reply.record().composing).toBeUndefined();
  expect(events('vacation_digest')).toHaveLength(1);
  expect(reply.record().digests).toHaveLength(1);
  await end(task);
  expect(toOwner()).toHaveLength(1); // a digest that went is not followed by a plain one
});

test('the digest turn is a quiet one that sends only to the digest, and a long one is sent back', async () => {
  on();
  aDay();
  await digest.write('daily');
  const task = theDigestTask();
  await agentSends(task, [
    { type: 'message', to: 'U_LEE', text: 'hello' },
    { type: 'message', to: 'digest', text: 'x'.repeat(2500) },
  ]);
  // the owner hears of the refusals in the digest turn's own thread, headed for what it is; no digest went
  const told = toOwner().join('\n');
  expect(told).toContain('Writing your digest');
  expect(told).not.toContain('Looking at the team');
  expect(told).not.toContain('Vacation mode, the last day');
  expect(ledger.items(task).map((i) => i.state)).toEqual(['refused', 'refused']);
  expect(ledger.items(task).at(-1)?.history.at(-1)?.[2]).toContain('it is long');
  expect(bot.messages.filter((m) => m['channel'] === 'D_U_LEE')).toEqual([]);
  await agentSends(task, [{ type: 'message', to: 'digest', text: '**Done**\n- Sam: merged #12' }]);
  expect(toOwner().filter((m) => m.includes('Vacation mode, the last day'))).toHaveLength(1);
});

test('a digest turn that ends without one is replaced by a plain digest from the same facts', async () => {
  on();
  aDay();
  await digest.write('daily');
  await end(theDigestTask());
  const posted = toOwner();
  expect(posted).toHaveLength(1);
  expect(posted[0]).toContain('**Done**');
  expect(posted[0]).toContain('Sam: merged the retry PR');
  expect(posted[0]?.toLowerCase().split('merged the retry pr').length).toBe(2); // told twice by the looks, once here
  expect(posted[0]).toContain('Lee: The API key is blocking the release');
  expect(posted[0]).toContain('2 more held back by your rules');
  expect(posted[0]).toContain('Pat: a contract question only you can answer');
  expect(posted[0]).toContain('Lee: the reply could not be sent (the channel is closed)');
  expect(posted[0]).not.toContain('Sam: a pay question'); // the hold the owner answered is not Needs you
  expect(posted[0]).toContain('2 answered for you');
  expect(reply.record().composing).toBeUndefined();
});

test('a digest turn that cannot start is replaced at once by the plain digest', async () => {
  on();
  aDay();
  startThread.mockImplementation(() => Promise.resolve([null, 'T3 is down']));
  await digest.write('daily');
  const posted = toOwner();
  expect(posted).toHaveLength(1);
  expect(posted[0]).toContain('Sam: merged the retry PR');
  expect(posted[0]).toContain('2 answered for you');
});

test('a digest turn that is gone (a restart took it) is replaced by the plain digest on the next pass', async () => {
  on({ vacation_team: [] });
  aDay();
  await digest.write('daily');
  delete state.tasks[reply.record().composing?.task ?? ''];
  vacation.tick();
  await settled();
  expect(toOwner()).toHaveLength(1);
  expect(toOwner()[0]).toContain('Sam: merged the retry PR');
  expect(reply.record().composing).toBeUndefined();
});

// --- the counts: conversations, not events --------------------------------------------------------------------------------

// The line the digest turn is told the owner will get, after a day of the given conversations.
async function repliesOf(fill: () => void): Promise<string> {
  on({ vacation_team: [] });
  fill();
  await digest.write('daily');
  return /leave it out\): Replies: (.*)\n/.exec(prompts[0] ?? '')?.[1] ?? '';
}

test('a person who wrote three times and got two replies counts once, as answered; the line adds up', async () => {
  const line = await repliesOf(() => {
    happen('U_ALEX', 'D1 dm', SEEN, SENT, SENT, NOTHING);
  });
  expect(line).toBe('1 conversation · 1 answered for you');
});

test('the day of five conversations adds up: each is counted once, where it stands at the digest', async () => {
  const line = await repliesOf(aDay);
  expect(line).toBe(
    '5 conversations · 2 answered for you · 1 waiting on you · 1 needed no reply · 1 could not be sent · ' +
      '1 asked to stop or pause my reviews (done, not for you)',
  );
  expect(line).not.toContain('came in');
  expect(line).not.toContain('left alone');
});

test('a hold the owner answered counts as answered, not waiting, and is not in Needs you', async () => {
  on({ vacation_team: [] });
  happen('U_SAM', 'D2 dm', SEEN, held('Sam: a pay question only you can answer'));
  expect(Object.values(reply.record().chats ?? {})[0]?.open?.kind).toBe('held');
  happen('U_SAM', 'D2 dm', SENT);
  await digest.write('daily');
  expect(prompts[0]).toContain('1 conversation · 1 answered for you');
  expect(prompts[0]).not.toContain('waiting on you');
  expect(prompts[0]).not.toContain('a pay question');
  expect(prompts[0]).toContain('still open now (held replies, replies that could not go):\n(none)');
});

test('a hold the owner declined is a conversation that needed no reply, and a replaced one is being answered again', async () => {
  const line = await repliesOf(() => {
    happen('U_SAM', 'D2 dm', SEEN, held('Sam: a pay question'));
    reply.event(VACATION_EVENTS.skipped, 'Sam left alone', {}, { user: 'U_SAM', conv: 'D2 dm', outcome: 'declined' });
    happen('U_PAT', 'D3 dm', SEEN, held('Pat: a contract question'));
    reply.event(VACATION_EVENTS.skipped, 'Pat replaced', {}, { user: 'U_PAT', conv: 'D3 dm', outcome: 'unheld' });
  });
  expect(line).toBe('2 conversations · 1 needed no reply · 1 still being answered');
  expect(prompts[0]).not.toContain('a pay question');
  expect(prompts[0]).not.toContain('a contract question');
});

test('a thanks that needed no reply after a reply went leaves the conversation answered, and one with none is no reply needed', async () => {
  const line = await repliesOf(() => {
    happen('U_KIM', 'D4 dm', SEEN, NOTHING);
    happen('U_ALEX', 'D1 dm', SEEN, SENT, NOTHING);
    happen('U_LEE', 'D5 dm', SEEN, NOTHING, NOTHING);
  });
  expect(line).toBe('3 conversations · 1 answered for you · 2 needed no reply');
});

test('two conversations of one person, or one person in two places, are two; two senders of one thread are two', async () => {
  const line = await repliesOf(() => {
    happen('U_ALEX', 'C1 111.1', SEEN, SENT);
    happen('U_ALEX', 'C2 222.2', SEEN, SENT);
    happen('U_PAT', 'C1 111.1', SEEN, SENT);
  });
  expect(line).toBe('3 conversations · 3 answered for you');
});

test('Needs you lists each open line once, and the plain digest follows the same rule', async () => {
  on({ vacation_team: [] });
  happen('U_PAT', 'D3 dm', SEEN, held('Pat: a contract question only you can answer'));
  happen('U_PAT', 'C1 111.1', SEEN, held('Pat: a contract question only you can answer'));
  happen('U_SAM', 'D2 dm', SEEN, held('Sam: a pay question only you can answer'), SENT);
  await digest.write('daily');
  const facts = reply.record().composing?.facts;
  expect(facts?.needs).toEqual(['Pat: a contract question only you can answer']);
  expect(facts?.replies.waiting).toBe(2);
  const plain = facts ? digest.plain(facts) : '';
  expect(plain).toContain('**Needs you**\n- Pat: a contract question only you can answer');
  expect(plain).not.toContain('a pay question');
});

test('a hold still open at a digest carries into the next ones, until it is answered; resolved conversations do not', async () => {
  on({ vacation_team: [] });
  happen('U_PAT', 'D3 dm', SEEN, held('Pat: a contract question only you can answer'));
  happen('U_KIM', 'D4 dm', SEEN, NOTHING);
  const digestNow = async (): Promise<string> => {
    await digest.write('daily');
    await end(Object.values(state.tasks).filter(digest.isDigest).at(-1) ?? theDigestTask());
    return prompts.at(-1) ?? '';
  };
  const first = await digestNow();
  expect(first).toContain('2 conversations · 1 waiting on you · 1 needed no reply');
  expect(first).toContain('- Pat: a contract question only you can answer');
  // the next day: only the hold is left, and it is still Needs you and still waiting
  const second = await digestNow();
  expect(second).toContain('1 conversation · 1 waiting on you');
  expect(second).not.toContain('needed no reply');
  expect(second).toContain('- Pat: a contract question only you can answer');
  // the owner answers it: the next digest counts it answered, and nothing waits any more
  happen('U_PAT', 'D3 dm', SENT);
  const third = await digestNow();
  expect(third).toContain('1 conversation · 1 answered for you');
  expect(third).not.toContain('waiting on you');
  expect(third).toContain('still open now (held replies, replies that could not go):\n(none)');
  // and after that, a day with nothing sends no digest
  const turns = startThread.mock.calls.length;
  await digest.write('daily');
  expect(startThread.mock.calls.length).toBe(turns);
});

test('a hold the owner declined or that was replaced does not carry over, and none does into the closing digest', async () => {
  on({ vacation_team: [] });
  happen('U_SAM', 'D2 dm', SEEN, held('Sam: a pay question'));
  reply.event(VACATION_EVENTS.skipped, 'Sam left alone', {}, { user: 'U_SAM', conv: 'D2 dm', outcome: 'declined' });
  happen('U_PAT', 'D3 dm', SEEN, held('Pat: a contract question'));
  reply.event(VACATION_EVENTS.skipped, 'Pat replaced', {}, { user: 'U_PAT', conv: 'D3 dm', outcome: 'unheld' });
  happen('U_KIM', 'D4 dm', SEEN, held('Kim: a hire question'));
  await digest.write('daily');
  expect(Object.keys(reply.record().chats ?? {})).toEqual(['U_KIM D4 dm']); // only the open hold
  await digest.write('ended');
  expect(prompts.at(-1)).toContain('1 conversation · 1 waiting on you');
  expect(reply.record().chats).toEqual({}); // the mode is over: nothing is carried
});

test('a day with only review stops still tells them', async () => {
  const line = await repliesOf(() => {
    reply.event(VACATION_EVENTS.reviews, 'Dev asked to stop reviews');
  });
  expect(line).toBe('1 asked to stop or pause my reviews (done, not for you)');
});

test('the digest turn is told Needs you is only for what nobody but the owner can do, and a teammate waiting on a teammate is not that', async () => {
  on();
  aDay();
  await digest.write('daily');
  const asked = prompts[0] ?? '';
  expect(asked).toContain('**Needs you**: only what nobody but');
  expect(asked).toContain('A teammate waiting on another teammate (a review, an answer, a merge) is never Needs you');
  expect(asked).toContain('under Toward your goals as a risk when it threatens a goal, and nowhere else');
});

// --- when there is nothing to tell ---------------------------------------------------------------------------------------

test('a day with nothing in it sends no digest and starts no turn', async () => {
  on();
  reply.record().digest = MON_10 - DAY;
  await digest.write('daily');
  expect(startThread).not.toHaveBeenCalled();
  expect(toOwner()).toEqual([]);
  expect(reply.record().digest).toBe(MON_10); // the next one is a day on
  // the same for the mode's end
  await digest.write('ended');
  expect(startThread).not.toHaveBeenCalled();
  expect(toOwner()).toEqual([]);
});

test('a digest comes a day after the mode began, from the pass that sees it due', async () => {
  on({ vacation_team: [] });
  vacation.tick();
  await settled();
  expect(startThread).not.toHaveBeenCalled();
  setSystemTime(new Date(MON_10 + DAY + HOUR));
  team.team().report = ['Sam: merged the retry PR'];
  vacation.tick();
  await settled();
  expect(prompts.some((p) => p.includes('daily digest of the last day'))).toBe(true);
});

test('the digest when the mode ends tells the whole time away and keeps no thread for notes', async () => {
  on();
  aDay();
  await digest.write('ended');
  expect(prompts[0]).toContain('closing summary of the whole time away');
  await agentSends(theDigestTask(), [{ type: 'message', to: 'digest', text: '**Done**\n- Sam: merged #12' }]);
  expect(toOwner()[0]).toContain('While you were away');
  expect(toOwner()[0]).not.toContain('Reply here to leave a note');
  expect(reply.record().digests ?? []).toEqual([]);
});

// --- the owner's notes ---------------------------------------------------------------------------------------------------

async function aPostedDigest(): Promise<{ thread: string; task: Task }> {
  on();
  aDay();
  await digest.write('daily');
  const task = theDigestTask();
  await agentSends(task, [{ type: 'message', to: 'digest', text: '**Done**\n- Sam: merged #12' }]);
  const thread = (reply.record().digests?.[0] ?? '').split(' ')[1] ?? '';
  expect(thread).not.toBe('');
  return { thread, task };
}

const ownerSays = (text: string, thread: string, ts = '900.0001'): Promise<void> =>
  receive(routing.route, { channel: OWNER_DM, channel_type: 'im', ts, thread_ts: thread, user: OWNER, text }, false);

test("the owner's reply in a digest's thread is kept as a note and answered with a reaction, and starts no case", async () => {
  const { thread } = await aPostedDigest();
  const react = spyOn(bot.reactions as { add: (kw: Json) => Promise<unknown> }, 'add');
  const turns = startThread.mock.calls.length;
  const tasksBefore = Object.keys(state.tasks).length;
  await ownerSays('Payments before everything else this week', thread);
  expect(team.notes()).toEqual(['Payments before everything else this week']);
  expect(react).toHaveBeenCalledTimes(1);
  expect((react.mock.calls[0] as unknown[] | undefined)?.[0]).toMatchObject({
    channel: OWNER_DM,
    timestamp: '900.0001',
    name: 'memo',
  });
  expect(startThread.mock.calls.length).toBe(turns); // no new chat for it
  expect(Object.keys(state.tasks).length).toBe(tasksBefore);
  expect(events('vacation_team_note')).toHaveLength(1);
  expect(keptNotes(COMP.db.select().from(eventsTable).all() as never)).toEqual([
    'Payments before everything else this week',
  ]);
  // more notes pile up, oldest first
  await ownerSays('And ping Lee about the key', thread, '900.0002');
  expect(team.notes()).toEqual(['Payments before everything else this week', 'And ping Lee about the key']);
});

test('the next team look and the next digest read the notes next to the goals', async () => {
  const { thread } = await aPostedDigest();
  await ownerSays('Payments before everything else this week', thread);
  prompts = [];
  await team.start(MON_10 + 5 * HOUR);
  expect(prompts[0]).toContain('Payments before everything else this week');
  aDay();
  await digest.write('daily');
  expect(prompts.at(-1)).toContain('Payments before everything else this week');
});

test('a reply outside a digest thread is no note, and nor is one once the mode is off', async () => {
  const { thread } = await aPostedDigest();
  expect(await digest.noted(OWNER_DM, '123.456', 'not in the digest thread', '900.0003')).toBe(false);
  setSettings({ vacation: false });
  expect(await digest.noted(OWNER_DM, thread, 'too late', '900.0004')).toBe(false);
  expect(team.notes()).toEqual([]);
});

test('the notes go when the mode ends, and a new stay starts without them', async () => {
  const { thread } = await aPostedDigest();
  await ownerSays('Payments before everything else this week', thread);
  expect(team.notes()).toHaveLength(1);
  await digest.write('ended');
  expect(team.notes()).toEqual([]);
  expect(reply.record().digests).toEqual([]);
  expect(events('vacation_team_notes_cleared')).toHaveLength(1);
  // the hub's list stops showing them at the clearing
  expect(keptNotes(COMP.db.select().from(eventsTable).all() as never)).toEqual([]);

  // a stay that begins anew
  reply.record().notes = [{ at: MON_10, text: 'left over' }];
  reply.record().active = false;
  setSettings({ vacation: true });
  vacation.tick();
  await settled();
  expect(team.notes()).toEqual([]);
});

test('the digest preview on the hub counts a line two looks both reported once', () => {
  const rows = [
    { at: MON_10, kind: 'report', text: 'Sam: merged #12\nLee: blocked' },
    { at: MON_10 + 1, kind: 'report', text: 'sam: merged #12' },
    { at: MON_10 + 2, kind: 'nudged', text: '' },
    { at: MON_10 + 3, kind: 'held', text: '' },
  ] as Json[];
  expect(digestPreview(rows, MON_10 + HOUR)).toEqual({
    lines: ['Sam: merged #12', 'Lee: blocked'],
    nudged: 1,
    held: 1,
  });
});
