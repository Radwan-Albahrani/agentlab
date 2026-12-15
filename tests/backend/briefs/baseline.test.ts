// The text of every brief the companion writes for the agent or the triage model, pinned in full (the snapshot beside it).
// Sam owns the companion, Alex is a colleague, Ali sends the messages to the person who is away.
import { fresh, slack, t3Quiet } from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, expect, mock, setSystemTime, spyOn, test } from 'bun:test';
import { chat, useSlack } from '#backend/src/features/channels/index.ts';
import type { Transport } from '@agentlab/platform/chat';
import { bridgeClient as t3 } from '#backend/src/features/chats/index.ts';
import { prompts, tasking as tasks } from '#backend/src/features/tasks/index.ts';
import { aTask } from '#tests/backend/support/companion/helpers-tasks.ts';

const PERSON = '491700000002@s.whatsapp.net'; // Alex's 1:1 chat on Sam's own WhatsApp account
const GROUP = '120363000000000001@g.us';

// A WhatsApp that is Sam's own account, standing in for the real transport.
class FakeWhatsapp {
  readonly APP = 'WhatsApp';
  readonly HISTORY = false;
  readonly OWN_ACCOUNT = true;
  readonly TOPICS = false;
  isGuest = (): boolean => false;
  guestPrivate = (): boolean => false;
  isDm = (c: string): boolean => c === PERSON;
  name = (u: string): string => u;
  channelName = (): string => '';
  via = (): string => 'in your WhatsApp chat with Alex (+491700000002)';
}

beforeEach(async () => {
  await fresh();
  useSlack(slack);
  process.env['TZ'] = 'UTC';
  setSystemTime(new Date('2026-12-10T10:00:00Z'));
  chat.use('whatsapp', new FakeWhatsapp() as unknown as Transport);
});
afterEach(() => {
  chat.unuse('whatsapp');
  mock.restore();
});

const OPEN_POLLS =
  '\n\nOpen polls the companion is running:\n- p1: "Lunch?" in channel C1, single choice, closes Dec 11';
const SENT = '1.1: C1: hello team';

const base = {
  ask: 'how many open PRs are there?',
  owner: 'Sam',
  where: 'Slack channel C1, thread 5.1',
  lines: ['Sam: how many open PRs are there?'],
  files: ['/files/c1-51/report.png'],
  folder: 'c1-51',
  channel: 'C1',
  channels: [{ id: 'C1', name: 'general', member: true }],
  openPolls: '',
  conversation: 'C1',
};

test('a task', () => {
  const task = (o: Partial<Parameters<typeof prompts.task>[0]> = {}): string => prompts.task({ ...base, ...o });
  expect(task()).toMatchSnapshot('task: thread in a channel, owner');
  expect(task({ fresh: true })).toMatchSnapshot('task: new message in a channel, owner');
  expect(task({ fresh: true, channel: '', where: 'a DM with you', conversation: 'D1', lines: [] })).toMatchSnapshot(
    'task: slack DM, owner, nothing before it',
  );
  expect(
    task({
      fresh: true,
      history: ['- 2026-12-09: fixed the login (T3 chat A)'],
      openPolls: OPEN_POLLS,
      autoSettle: true,
      native: true,
    }),
  ).toMatchSnapshot('task: with history, open polls, auto settle and native');
  expect(task({ fresh: true, ownTask: true, channel: '', where: 'a DM with you', conversation: 'D1' })).toMatchSnapshot(
    'task: own topic',
  );
  expect(task({ guest: 'Alex' })).toMatchSnapshot('task: colleague');
  expect(task({ guest: 'Alex', approved: true })).toMatchSnapshot('task: colleague, approved');
  expect(task({ guest: 'Alex', direct: true })).toMatchSnapshot('task: group direct');
  expect(
    task({
      fresh: true,
      channel: PERSON,
      conversation: PERSON,
      where: "Sam's WhatsApp chat with Alex",
      folder: `${PERSON}-51`,
      person: true,
      people: ['Alex'],
      lines: ['Alex: can you check the invoice?', 'Sam: @Leafy summarise it'],
    }),
  ).toMatchSnapshot("task: a person's chat on the owner's own account");
  expect(
    task({
      fresh: true,
      channel: GROUP,
      conversation: GROUP,
      where: `WhatsApp channel ${GROUP}, thread 5.1`,
      folder: `${GROUP}-51`,
    }),
  ).toMatchSnapshot('task: whatsapp group');
  expect(task({ fresh: true, lines: [], files: [], where: 'in Slack, elsewhere', channel: 'C7' })).toMatchSnapshot(
    'task: elsewhere',
  );
});

test('the pieces around a task', () => {
  expect(prompts.standardStart('/out/c1-51')).toMatchSnapshot('standard start');
  expect(prompts.escalated('needs a big change')).toMatchSnapshot('escalated');
  expect(prompts.escalated('')).toMatchSnapshot('escalated, no reason');
  expect(prompts.nudge('Alex', '/out/c1-51')).toMatchSnapshot('nudge');
  expect(prompts.ownerPrivate('Sam', 'Alex', '/out/c1-51', 'tell Alex it is done')).toMatchSnapshot('owner private');
  expect(prompts.ownerPrivate('Sam', 'Alex', '/out/c1-51', 'wait', 'delete the repo')).toMatchSnapshot(
    'owner private, an approval waits',
  );
  expect(prompts.instructions('be brief', 'Slack', 'use english', 'billing', 'ask first')).toMatchSnapshot(
    'standing instructions',
  );
  expect(prompts.sendingUpdate(undefined, '/out/c1-51', 'Sam')).toMatchSnapshot('sending update');
  expect(prompts.sendingFingerprint()).toMatchSnapshot('sending fingerprint');
  expect(prompts.pollChanges('Sam', OPEN_POLLS)).toMatchSnapshot('poll changes');
  expect(prompts.editing('Sam', SENT)).toMatchSnapshot('editing');
  expect(prompts.answerFrom('Alex', 'WhatsApp', 'Sam')).toMatchSnapshot('answer from');
  expect(prompts.followUpReminder('Sam')).toMatchSnapshot('follow-up reminder');
  expect(prompts.colleagueTurn('Alex', 'Sam')).toMatchSnapshot('colleague turn');
  expect(prompts.ownerInThread('Sam', 'Alex')).toMatchSnapshot('owner in thread');
});

test('a follow-up', async () => {
  t3Quiet();
  const sent: string[] = [];
  spyOn(t3, 'send').mockImplementation((_tid, msg) => {
    sent.push(msg);
    return Promise.resolve({ ok: true });
  });
  const task = aTask({ running: false });
  await tasks.followUp(task, 'and the second one?', null, '9.5', 'thread');
  const colleague = aTask({ running: false, kind: 'colleague', who: 'U_ALEX' });
  await tasks.followUp(colleague, 'one more thing', null, '9.6', 'thread', 'U_ALEX', false, 'WhatsApp');
  expect(sent).toMatchSnapshot('follow-up: owner, then a colleague answering from WhatsApp');
});

test('the errands, the hub and the drafts', () => {
  const channels = [{ id: 'C1', name: 'general', member: true }];
  expect(
    prompts.errand('Alex', 'wrote to you', 'Sam', 'please send me the invoice', ['Alex: hi'], ['/f/x.pdf'], 'req-C1-5'),
  ).toMatchSnapshot('errand');
  expect(prompts.errand('Alex', 'wrote to you', 'Sam', 'x', [], [], 'req-C1-5')).toMatchSnapshot(
    'errand, no lines or files',
  );
  expect(prompts.hubAsk('post the update', 'Sam', 'C1', channels, 'ask-1', true, OPEN_POLLS)).toMatchSnapshot(
    'hub ask, preview, channel picked',
  );
  expect(prompts.hubAsk('post the update', 'Sam', '', [], 'ask-1', false, '')).toMatchSnapshot(
    'hub ask, no preview, no channel',
  );
  expect(prompts.reviseDraft('/drafts', 'd1', 'Sam', 'shorter', 2)).toMatchSnapshot('draft revision');
  expect(prompts.reviseDraft('/drafts', 'd1', 'Sam', 'shorter', 2, true)).toMatchSnapshot('draft revision, video');
});

const ASK = {
  who: 'Ali',
  owner: 'Sam',
  where: 'a direct message',
  until: 'until Dec 20',
  note: 'back on the 20th',
  asked: 'can you approve my access?',
  lines: ['Ali: can you approve my access?'],
  files: ['/f/shot.png'],
  folder: 'req-C1-5',
  toOwner: ['Sure, done.'],
  similar: ['Approved.'],
};

test('vacation mode', () => {
  expect(prompts.vacation(ASK)).toMatchSnapshot('vacation');
  expect(
    prompts.vacation({ ...ASK, until: '', note: '', files: [], lines: [], toOwner: [], similar: [] }),
  ).toMatchSnapshot('vacation, bare');
  const more = {
    who: 'Ali',
    owner: 'Sam',
    more: 'and the repo?',
    all: 'a\nand the repo?',
    lines: ['Ali: hi'],
    files: [],
  };
  expect(
    prompts.vacationJoin({ ...more, where: 'a mention in #general', sent: 'Done.', folder: 'req-C1-5' }),
  ).toMatchSnapshot('vacation join');
  expect(prompts.vacationMore(more)).toMatchSnapshot('vacation more');
  expect(prompts.vacationFollowUp({ ...more, sent: 'Done.', files: ['/f/shot.png'] })).toMatchSnapshot(
    'vacation follow-up',
  );
  expect(prompts.vacationFix({ who: 'Ali', why: 'it promises a file it does not carry' })).toMatchSnapshot(
    'vacation fix',
  );
  const check = {
    ...ASK,
    draft: 'Sam is away; he will confirm.',
    sent: [{ name: 'shot.png', kind: 'image' as const, label: 'PNG image', size: '82 kB' }],
    files: [{ name: 'a.txt', kind: 'text' as const, label: 'text file', size: '1 kB', text: 'hello' }],
    byOwner: true,
    agentNotes: 'looked it up',
    agentUnsure: true,
    final: false,
  };
  expect(prompts.vacationCheck(check)).toMatchSnapshot('vacation check');
  expect(
    prompts.vacationCheck({
      ...check,
      sent: [],
      files: [],
      byOwner: false,
      agentNotes: '',
      agentUnsure: false,
      final: true,
    }),
  ).toMatchSnapshot('vacation check, final');
  expect(prompts.vacationLook({ who: 'Ali', owner: 'Sam', where: 'a direct message', asked: 'hi' })).toMatchSnapshot(
    'vacation look',
  );
});

test('vacation team and digest', () => {
  const team = {
    owner: 'Sam',
    until: 'Sun Dec 20 2026',
    matters: 'ship the release',
    notes: ['watch CI'],
    team: [{ id: 'U1', name: 'Alex', github: ['alex-dev'] }],
    open: ['- #12 Fix login (alex-dev)'],
    gone: ['- #9 Old'],
    recent: ['Alex: review #12'],
    reported: ['Alex: merged #8'],
    folder: 'team-1',
  };
  expect(prompts.vacationTeam(team)).toMatchSnapshot('vacation team');
  expect(
    prompts.vacationTeam({ ...team, until: '', matters: '', notes: [], gone: [], recent: [], reported: [], open: [] }),
  ).toMatchSnapshot('vacation team, bare');
  const digest = {
    owner: 'Sam',
    when: 'daily' as const,
    matters: 'ship the release',
    notes: ['watch CI'],
    report: ['Alex: merged #12'],
    reminded: [{ to: 'Alex', text: 'review #12', matters: 'release' }],
    heldBack: 2,
    needs: ['a held reply to Ali'],
    replies: '3 replies',
    folder: 'team-2',
  };
  expect(prompts.vacationDigest(digest)).toMatchSnapshot('vacation digest');
  expect(
    prompts.vacationDigest({
      ...digest,
      when: 'ended',
      matters: '',
      notes: [],
      report: [],
      reminded: [],
      heldBack: 0,
      needs: [],
      replies: '',
    }),
  ).toMatchSnapshot('vacation digest, ended and bare');
});

test('what the triage model reads', () => {
  expect(prompts.triage('Sam', 'Alex', 'Alex: hi', ['Alex: can you send the invoice?'])).toMatchSnapshot('triage');
  expect(prompts.triage('Sam', 'Alex', '', ['hi'])).toMatchSnapshot('triage, nothing before');
  expect(prompts.caseTitle('Slack #general', ['Alex: the build is red'])).toMatchSnapshot('case title');
  expect(prompts.caseSummary('Sam', 'Leafy', 'Slack #general', ['Alex: the build is red'])).toMatchSnapshot(
    'case summary',
  );
  expect(prompts.sideAnswer('how long?', 'it is running tests')).toMatchSnapshot('side answer');
});
