// The owner's "/assign" on Slack, and what it does to where a person's new chats start.
import { OWNER, bot, fresh, receive, setSettings, t3Quiet, user } from '#tests/backend/support/companion/harness.ts';
import { knowPeople } from '#tests/backend/support/companion/helpers-routing.ts';
import { afterAll, afterEach, beforeEach, expect, spyOn, test, type Mock } from 'bun:test';
import { bridgeClient as t3, projects } from '#backend/src/features/chats/index.ts';
import { routing } from '#backend/src/features/companions/index.ts';
import { state, type Json } from '#backend/src/features/tasks/index.ts';
import { config } from '#tests/backend/support/companion/env.ts';
import { NAMES } from '@agentlab/platform/chat/slack/fake';

// ids shaped as Slack's, known to the fake by name
const ALEX = 'U0000000003';
const SAM = 'U0000000004';
NAMES[ALEX] = 'Alex';
NAMES[SAM] = 'Sam Stone';
afterAll(() => {
  delete NAMES[ALEX];
  delete NAMES[SAM];
});

const PROJECTS: [root: string, title: string, repo: string][] = [
  ['/workspace/platform', 'platform', ''],
  ['/workspace/shop', 'Shop', 'acme/shop'],
  ['/workspace/blog-src', 'blog', 'acme/website'],
  ['/workspace/a/api', 'API', 'acme/api'],
  ['/workspace/b/api', 'API', 'sam/api'],
];

function profiles(rows = PROJECTS): void {
  projects.useProfiles(
    () =>
      new Map(
        rows.map(([root, title, repo]) => [
          root,
          {
            title,
            root,
            names: new Set([title.toLowerCase()]),
            repos: new Set(repo ? [repo] : []),
            vocab: new Set<string>(),
          },
        ]),
      ),
  );
}

let started: string[] = [];
let react: Mock<typeof bot.reactions.add>;

beforeEach(async () => {
  await fresh();
  for (const id of [ALEX, SAM]) NAMES[id] ??= id;
  await knowPeople();
  profiles();
  setSettings({ default_project: '/workspace/platform', access: [ALEX], person_projects: {} });
  t3Quiet();
  react = spyOn(bot.reactions, 'add');
  started = [];
  spyOn(t3, 'startThread').mockImplementation((project: string) => {
    started.push(project);
    return Promise.resolve([`T_${started.length}`, '']);
  });
});
afterEach(() => {
  projects.useProfiles(null);
});

let ts = 100;

async function write(channel: string, who: string, text: string, mentioned = false): Promise<void> {
  ts += 1;
  const msg: Json = { ts: `${ts}.0`, user: who, text };
  bot.thread(channel, `${ts}.0`).push(msg);
  const type = channel.startsWith('D') ? 'im' : 'channel';
  await receive(routing.route, { ...msg, channel, channel_type: type }, mentioned);
}

const owner = (text: string): Promise<void> => write('D_OWNER', OWNER, text);
const tag = (words: string): string => `<@BCOMPANION> ${words}`;
// what the owner was told last, in their chat with the companion
const told = (): string => bot.messages.findLast((m) => m['channel'] === 'D_OWNER')?.['text'] as string;
const kept = (): unknown => config.stored('person_projects');

test('a mention sets the project, confirmed to the owner alone, with no chat or task', async () => {
  await write('C_TECH', OWNER, tag(`/assign <@${ALEX}> shop`), true);
  expect(kept()).toEqual({ [ALEX]: '/workspace/shop' });
  expect(told()).toBe("Alex's requests now open in Shop.");
  expect(bot.messages.filter((m) => m['channel'] === 'C_TECH')).toEqual([]);
  expect(started).toEqual([]);
  expect(Object.keys(state.tasks)).toEqual([]);
});

test.each([
  ['shop', '/workspace/shop'],
  ['SHOP', '/workspace/shop'],
  ['acme/shop', '/workspace/shop'],
  ['website', '/workspace/blog-src'],
  ['blog-src', '/workspace/blog-src'],
])('a project is found by %s', async (wanted, root) => {
  await owner(`$assign <@${ALEX}> ${wanted}`);
  expect(kept()).toEqual({ [ALEX]: root });
});

test('no match and several matches list the titles and change nothing', async () => {
  await owner(`/assign <@${ALEX}> shopp`);
  expect(told()).toBe('No project is called "shopp". Projects: API (a/api), API (b/api), blog, platform, Shop.');
  await owner(`/assign <@${ALEX}> api`);
  expect(told()).toContain('fits several projects: API (a/api), API (b/api).');
  expect(kept()).toEqual({});
});

test('auto clears it, and the word alone says what is set', async () => {
  await owner(`/assign <@${ALEX}> shop`);
  await owner(`/assign <@${ALEX}>`);
  expect(told()).toStartWith("Alex's requests open in Shop. Projects:");
  await owner('/assign');
  expect(told()).toStartWith('Alex: Shop. Projects:');
  await owner(`/assign <@${ALEX}> auto`);
  expect(told()).toBe("Alex's requests are automatic again.");
  expect(kept()).toEqual({});
});

test('with nobody named in a channel it says how to write it', async () => {
  await write('C_TECH', OWNER, tag('/assign shop'), true);
  expect(told()).toContain('/assign @Name <project>');
  expect(kept()).toEqual({});
});

test("in the owner's DM with someone it is about them", async () => {
  spyOn(user.conversations, 'info').mockImplementation(() =>
    Promise.resolve({ ok: true, channel: { name: '', is_member: true, user: ALEX } }),
  );
  await write('D_ALEX', OWNER, tag('/assign shop'), true);
  expect(kept()).toEqual({ [ALEX]: '/workspace/shop' });
  expect(bot.messages.filter((m) => m['channel'] === 'D_ALEX')).toEqual([]);
  expect(told()).toBe("Alex's requests now open in Shop.");
});

// The owner's DM with someone, as the owner's token reads it.
function dmWith(info: Json, said: Json[] = []): void {
  spyOn(user.conversations, 'info').mockImplementation(() => Promise.resolve({ ok: true, channel: info }));
  spyOn(user.conversations, 'history').mockImplementation(() => Promise.resolve({ ok: true, messages: said }));
}

const reacted = (): [string, unknown][] => {
  const calls = react.mock.calls as unknown as [Json][];
  return calls.map(([kw]) => [String(kw['channel']), kw['name']]);
};

test('a command answered elsewhere says on the message how it went', async () => {
  await write('C_TECH', OWNER, tag(`/assign <@${ALEX}> shop`), true);
  await write('C_TECH', OWNER, tag(`/assign <@${ALEX}> attic`), true);
  await owner(`/assign <@${ALEX}> shop`);
  await write('C_TECH', OWNER, tag('/status'), true);
  await owner('/status');
  expect(reacted()).toEqual([
    ['C_TECH', 'white_check_mark'],
    ['C_TECH', 'warning'],
    ['C_TECH', 'white_check_mark'],
  ]);
});

test('where the companion cannot react it does not try', async () => {
  dmWith({ is_im: true, user: ALEX });
  await write('D_ALEX', OWNER, tag('/assign shop'), true);
  expect(reacted()).toEqual([]);
});

test('a reaction that fails does not fail the command', async () => {
  react.mockImplementation(() => Promise.reject(new Error('no reaction')));
  await write('C_TECH', OWNER, tag(`/assign <@${ALEX}> shop`), true);
  expect(kept()).toEqual({ [ALEX]: '/workspace/shop' });
  expect(told()).toBe("Alex's requests now open in Shop.");
});

test("the owner's tag in their DM with someone starts in that person's project", async () => {
  await owner(`/assign <@${ALEX}> shop`);
  dmWith({ is_im: true, user: ALEX }, [{ user: ALEX, ts: '50.0', text: 'the totals look wrong' }]);
  await write('D_ALEX', OWNER, tag('read AGENTS.md and pick up the next task'), true);
  expect(started).toEqual(['/workspace/shop']);
  expect(Object.values(state.tasks)[0]?.route.why).toBe("Alex's requests go to Shop");
});

test("a bare tag in that DM, an errand, starts in that person's project", async () => {
  await owner(`/assign <@${ALEX}> shop`);
  dmWith({ is_im: true, user: ALEX }, [{ user: ALEX, ts: '50.0', text: 'the totals look wrong' }]);
  await write('D_ALEX', OWNER, '<@BCOMPANION>', true);
  expect(started).toEqual(['/workspace/shop']);
});

test('a project the owner names in that DM still wins', async () => {
  await owner(`/assign <@${ALEX}> shop`);
  dmWith({ is_im: true, user: ALEX });
  await write('D_ALEX', OWNER, tag('in the blog project, fix the footer'), true);
  expect(started).toEqual(['/workspace/blog-src']);
});

test('a group DM is nobody’s', async () => {
  await owner(`/assign <@${ALEX}> shop`);
  dmWith({ is_mpim: true }, [{ user: ALEX, ts: '50.0', text: 'the totals look wrong' }]);
  await write('D_ALEX', OWNER, tag('pick up the next task'), true);
  expect(started).toEqual(['/workspace/platform']);
});

test('a person with no access is stored, said so, and given none', async () => {
  await owner(`/assign <@${SAM}> shop`);
  expect(told()).toBe("Sam Stone's requests now open in Shop. Sam Stone can't ask me for things yet.");
  expect(config.accessList()).toEqual([ALEX]);
  expect(kept()).toEqual({ [SAM]: '/workspace/shop' });
});

test("their new chat starts in their project and says why; the owner's own stays where it was", async () => {
  await owner(`/assign <@${ALEX}> shop`);
  await write('C_TECH', ALEX, tag('the totals look wrong'), true);
  expect(Object.values(state.tasks)[0]?.route).toEqual({
    project: '/workspace/shop',
    by: 'person',
    why: "Alex's requests go to Shop",
  });
  await write('C_TECH', OWNER, tag('the totals look wrong'), true);
  expect(started).toEqual(['/workspace/shop', '/workspace/platform']);
});

test.each([`assign <@${ALEX}> shop`, 'assign the bug to Alex', '/unknown shop'])(
  'the owner writing %p is an ordinary ask',
  async (words) => {
    await owner(words);
    expect(kept()).toEqual({});
    expect(started).toHaveLength(1);
  },
);

test('from someone else the command is only words, and it is not revealed', async () => {
  await write('C_TECH', ALEX, tag(`/assign <@${ALEX}> shop`), true);
  expect(kept()).toEqual({});
  expect(started).toHaveLength(1);
});

test('a project that is gone falls back to the default, and the owner is told', async () => {
  await owner(`/assign <@${ALEX}> shop`);
  profiles(PROJECTS.filter(([root]) => root !== '/workspace/shop'));
  await write('C_TECH', ALEX, tag('the totals look wrong'), true);
  expect(started).toEqual(['/workspace/platform']);
  await owner(`/assign <@${ALEX}>`);
  expect(told()).toContain("Alex's project is gone from T3");
});
