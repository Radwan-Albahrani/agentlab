import { OWNER, bot, fresh, receive, setSettings } from '#tests/backend/support/companion/harness.ts';
import { beforeEach, expect, mock, setSystemTime, spyOn, test } from 'bun:test';
import { TEAM_RUN_GAP_MS } from '@agentlab/core/vacation-rules';
import { COMP } from '#tests/backend/support/companion/env.ts';
import { bridgeClient as t3 } from '#backend/src/features/chats/index.ts';
import { chat } from '#backend/src/features/channels/index.ts';
import { routing } from '#backend/src/features/companions/index.ts';
import * as vacation from '#backend/src/features/cases/utils/vacation.ts';
import * as reply from '#backend/src/features/cases/utils/vacation-reply.ts';
import * as team from '#backend/src/features/cases/utils/vacation-team.ts';
import { vacationInfo } from '#backend/src/features/companions/utils/vacation.ts';
import { ledger, settled, state, type Json, type Task } from '#backend/src/features/tasks/index.ts';
import { agentSends, knowName } from '#tests/backend/support/companion/helpers-decisions.ts';
import { events as eventsTable } from '@agentlab/platform/companion/tables';

const MON_10 = Date.parse('2026-12-14T10:00:00Z');
const SAT_10 = Date.parse('2026-12-19T10:00:00Z');
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const TEAMMATES = ['U_ALI', 'U_BO'];
let prompts: string[] = [];

function on(over: Json = {}): void {
  setSettings({
    vacation: true,
    vacation_places: ['dms'],
    vacation_team: TEAMMATES,
    vacation_matters: 'The release on the 20th must not slip. Payments first. Do not nag about docs.',
    vacation_tz: 'UTC',
    github_people: [{ github: 'ali-dev', slack: 'U_ALI' }],
    ...over,
  });
}

beforeEach(async () => {
  mock.restore();
  await fresh();
  setSystemTime(new Date(MON_10));
  delete state.vacation;
  state.pulls = [];
  COMP.db.delete(eventsTable).run();
  for (const id of [OWNER, ...TEAMMATES]) await knowName(id);
  prompts = [];
  spyOn(t3, 'startThread').mockImplementation((_project, _title, prompt) => {
    prompts.push(prompt);
    return Promise.resolve(['T_TEAM', '']);
  });
});

const events = (kind: string) =>
  COMP.db
    .select()
    .from(eventsTable)
    .all()
    .filter((e) => e.kind === kind);
const sentTo = (channel: string): Json[] => bot.messages.filter((m) => m.channel === channel);
const theTask = (): Task => {
  const task = Object.values(state.tasks).find(team.isTeam);
  if (!task) throw new Error('no team look was started');
  return task;
};
const nudge = (to: string, keys: string[], over: Json = {}): Json => ({
  type: 'message',
  to,
  text: `PR waits for review (${keys.join(', ')})`,
  nudge: { keys, matters: 'The release must not slip', urgent: '' },
  ...over,
});

async function look(): Promise<Task> {
  vacation.tick();
  await settled();
  return theTask();
}

// --- when a look starts --------------------------------------------------------------------------------------------

test('a look starts while it is on, with a team, in working hours; its prompt holds the team, what matters and their PRs', async () => {
  on();
  state.pulls = [
    {
      id: 'o/r#7',
      repo: 'o/r',
      number: 7,
      title: 'Payments retry',
      url: 'https://github.com/o/r/pull/7',
      draft: false,
      author: 'Ali-Dev',
      avatar: '',
      labels: [],
      additions: 1,
      deletions: 1,
      created: new Date(MON_10 - 2 * DAY).toISOString(),
      updated: new Date(MON_10 - 2 * DAY).toISOString(),
      head: 'abc',
      ci: 'failing',
    },
  ];
  const task = await look();
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain('The release on the 20th must not slip');
  expect(prompts[0]).toContain('U_ALI');
  expect(prompts[0]).toContain('U_BO');
  expect(prompts[0]).toContain('ali-dev');
  expect(prompts[0]).toContain('o/r#7');
  expect(prompts[0]).toContain('CI failing');
  expect(task.audit?.via).toBe('vacation team');
  expect(team.team().running).not.toBe('');
  expect(prompts[0]).not.toContain('stranger');
});

test('it does not start when off, without a team, outside hours, on a weekend, or inside the gap', async () => {
  setSettings({ vacation: false, vacation_team: TEAMMATES, vacation_tz: 'UTC' });
  expect(team.due(MON_10)).toBe(false);
  on({ vacation_team: [] });
  expect(team.due(MON_10)).toBe(false);
  on();
  expect(team.due(Date.parse('2026-12-14T20:00:00Z'))).toBe(false);
  expect(team.due(SAT_10)).toBe(false);
  expect(team.due(MON_10)).toBe(true);
  await look();
  setSystemTime(new Date(MON_10 + HOUR));
  expect(team.due(MON_10 + HOUR)).toBe(false);
  // a look still running is not started twice, and one ended is again after the gap
  team.team().running = '';
  expect(team.due(MON_10 + HOUR)).toBe(false);
  expect(team.due(MON_10 + TEAM_RUN_GAP_MS + 1000)).toBe(true);
});

test('weekends count when the person allows them', () => {
  on({ vacation_weekends: true });
  expect(team.due(SAT_10)).toBe(true);
});

// --- what it may send ----------------------------------------------------------------------------------------------

test('a reminder that serves the instructions goes by the companions own DM, marked, with how to snooze, and is a case item', async () => {
  on();
  const task = await look();
  await agentSends(task, [nudge('U_ALI', ['pr:o/r#7:review'])]);
  const posted = sentTo('D_U_ALI');
  expect(posted).toHaveLength(1);
  const body = JSON.stringify(posted[0]);
  expect(body).toContain('behalf while they');
  expect(body).toContain('PR waits for review');
  expect(body).toContain('snooze');
  const item = ledger.items(task).find((i) => i.kind === 'message');
  expect(item?.state).toBe('sent');
  expect(item?.to).toBe('teammate');
  expect(item?.nudge?.keys).toEqual(['pr:o/r#7:review']);
  expect(events('vacation_team_nudged')).toHaveLength(1);
});

test('the agent may name a teammate by name or @mention; a stranger, the person and "owner" are refused', async () => {
  on();
  const task = await look();
  await agentSends(task, [
    nudge(chat.name('U_BO'), ['a']),
    nudge('<@U_ALI>', ['b']),
    nudge('U_STRANGER', ['c']),
    nudge(OWNER, ['d']),
  ]);
  const states = ledger.items(task).map((i) => i.state);
  expect(states.filter((s) => s === 'sent')).toHaveLength(2);
  expect(states.filter((s) => s === 'refused')).toHaveLength(2);
  expect(sentTo('D_U_BO')).toHaveLength(1);
  expect(sentTo('D_U_ALI')).toHaveLength(1);
  expect(sentTo('D_U_STRANGER')).toEqual([]);
  expect(sentTo('D_OWNER').some((m) => JSON.stringify(m).includes('PR waits'))).toBe(false);
});

test('at most the daily limit to one person: the second batch the same day is held, never sent', async () => {
  on();
  const task = await look();
  await agentSends(task, [nudge('U_ALI', ['a']), nudge('U_ALI', ['b'])]);
  expect(sentTo('D_U_ALI')).toHaveLength(1);
  const held = ledger.items(task).filter((i) => i.state === 'refused');
  expect(held).toHaveLength(1);
  expect(held[0]?.history.at(-1)?.[2]).toBe('already nudged today');
  expect(events('vacation_team_held')).toHaveLength(1);
  // the next day (and not past the repeat gap for another key) it may
  setSystemTime(new Date(MON_10 + DAY));
  await agentSends(task, [nudge('U_ALI', ['b'])]);
  expect(sentTo('D_U_ALI')).toHaveLength(2);
});

test('the same reminder is not repeated inside the days set', async () => {
  on();
  const task = await look();
  await agentSends(task, [nudge('U_ALI', ['pr:o/r#7:review'])]);
  setSystemTime(new Date(MON_10 + DAY));
  await agentSends(task, [nudge('U_ALI', ['pr:o/r#7:review'])]);
  expect(sentTo('D_U_ALI')).toHaveLength(1);
  expect(ledger.items(task).at(-1)?.history.at(-1)?.[2]).toContain('was sent lately');
  setSystemTime(new Date(MON_10 + 4 * DAY));
  await agentSends(task, [nudge('U_ALI', ['pr:o/r#7:review'])]);
  expect(sentTo('D_U_ALI')).toHaveLength(2);
});

test('outside the working hours or on a weekend the agents message is held', async () => {
  on();
  const task = await look();
  setSystemTime(new Date('2026-12-14T21:00:00Z'));
  await agentSends(task, [nudge('U_ALI', ['a'])]);
  setSystemTime(new Date(SAT_10));
  await agentSends(task, [nudge('U_ALI', ['b'])]);
  expect(sentTo('D_U_ALI')).toEqual([]);
  expect(ledger.items(task).every((i) => i.state === 'refused')).toBe(true);
});

test('instructions gate it: nothing outside them is sent unless it is urgent', async () => {
  on();
  const task = await look();
  await agentSends(task, [nudge('U_ALI', ['docs'], { nudge: { keys: ['docs'], matters: '', urgent: '' } })]);
  expect(sentTo('D_U_ALI')).toEqual([]);
  await agentSends(task, [nudge('U_ALI', ['main'], { nudge: { keys: ['main'], matters: '', urgent: 'ci_main' } })]);
  expect(sentTo('D_U_ALI')).toHaveLength(1);
  // with no instructions at all, only the urgent ones
  on({ vacation_matters: '' });
  await agentSends(task, [nudge('U_BO', ['x'])]);
  expect(sentTo('D_U_BO')).toEqual([]);
  await agentSends(task, [nudge('U_BO', ['y'], { nudge: { keys: ['y'], matters: '', urgent: 'blocker' } })]);
  expect(sentTo('D_U_BO')).toHaveLength(1);
});

test('nothing goes once vacation mode is off, nor with files', async () => {
  on();
  const task = await look();
  await agentSends(task, [nudge('U_ALI', ['a'], { files: ['x.txt'] })]);
  expect(sentTo('D_U_ALI')).toEqual([]);
  setSettings({ vacation: false });
  await agentSends(task, [nudge('U_BO', ['a'])]);
  expect(sentTo('D_U_BO')).toEqual([]);
});

// --- snooze ---------------------------------------------------------------------------------------------------------

const say = (user: string, text: string): Promise<void> =>
  receive(routing.route, { channel: `D_${user}`, channel_type: 'im', ts: '777.0001', user, text }, false);

test('a teammate replying snooze stops the reminders for three days, and is told', async () => {
  on();
  const task = await look();
  await agentSends(task, [nudge('U_ALI', ['a'])]);
  await say('U_ALI', 'snooze');
  await settled();
  expect(team.team().snoozed['U_ALI']).toBe(MON_10 + 3 * DAY);
  expect(sentTo('D_U_ALI').some((m) => JSON.stringify(m).includes('no more reminders for 3 days'))).toBe(true);
  expect(events('vacation_team_snoozed')).toHaveLength(1);
  setSystemTime(new Date(MON_10 + DAY));
  await agentSends(task, [nudge('U_ALI', ['fresh'])]);
  expect(ledger.items(task).at(-1)?.state).toBe('refused');
  setSystemTime(new Date(MON_10 + 4 * DAY));
  await agentSends(task, [nudge('U_ALI', ['fresh'])]);
  expect(ledger.items(task).at(-1)?.state).toBe('sent');
});

test('"snooze 5 days" is five; anyone outside the team, and other words, are not a snooze', async () => {
  on();
  await say('U_ALI', 'snooze for 5 days');
  expect(team.team().snoozed['U_ALI']).toBe(MON_10 + 5 * DAY);
  await say('U_STRANGER', 'snooze');
  expect(team.team().snoozed['U_STRANGER']).toBeUndefined();
  await say('U_BO', 'thanks, will look');
  expect(team.team().snoozed['U_BO']).toBeUndefined();
});

// --- the digest -----------------------------------------------------------------------------------------------------

test('the progress report is kept for the digest, and the digest carries it with the counts', async () => {
  on();
  const task = await look();
  await agentSends(task, [
    nudge('U_ALI', ['a']),
    { type: 'message', to: 'report', text: '- Ali: merged the retry PR\n- Bo: blocked on the API key' },
  ]);
  expect(team.team().report).toEqual(['Ali: merged the retry PR', 'Bo: blocked on the API key']);
  expect(sentTo('D_OWNER').some((m) => JSON.stringify(m).includes('merged the retry PR'))).toBe(false); // nothing yet
  reply.record().active = true;
  await vacation.digest('daily');
  const digest = sentTo('D_OWNER')
    .map((m) => JSON.stringify(m))
    .find((m) => m.includes('Vacation mode, the last day'));
  expect(digest).toContain('Team: Ali: merged the retry PR');
  expect(digest).toContain('1 reminder sent to the team');
  expect(team.team().report).toEqual([]);
});

// --- who sees what --------------------------------------------------------------------------------------------------

test('the person sees the team, what is missing for each, and the schedule; an admin only that it is on', () => {
  on();
  const settings = [
    [{ key: 'vacation' }, true],
    [{ key: 'vacation_team' }, TEAMMATES],
    [{ key: 'vacation_matters' }, 'Release first'],
    [{ key: 'github_people' }, [{ github: 'ali-dev', slack: 'U_ALI' }]],
  ] as never;
  const mine = vacationInfo(settings, [], true) as Json;
  expect(mine['team']).toEqual([
    { id: 'U_ALI', github: ['ali-dev'], missing: [] },
    { id: 'U_BO', github: [], missing: ['github'] },
  ]);
  expect(mine['matters']).toBe('Release first');
  expect((mine['schedule'] as Json)['perDay']).toBe(1);
  const admin = vacationInfo(settings, [], false) as Json;
  expect(Object.keys(admin).sort()).toEqual(['on', 'until']);
});

test('the team cannot hold the person, nor someone outside Slack', () => {
  expect(vacation.refusal({ vacation_team: [OWNER] })).toContain('you are not on it');
  expect(vacation.refusal({ vacation_team: ['5551234'] })).toContain('Pick people from Slack');
  expect(vacation.refusal({ vacation_team: TEAMMATES })).toBe('');
});

test('a reply task of vacation mode is not a team look, and a team look is not a reply case', async () => {
  on();
  const task = await look();
  expect(reply.isVacation(task)).toBe(false);
  expect(team.isTeam(task)).toBe(true);
});
