// The companion's two calls behind the hub's "Project" row and the agent's `companion project`.
import { SECRETS, config } from '#tests/backend/support/companion/env.ts';
import { OWNER, fresh, setSettings } from '#tests/backend/support/companion/harness.ts';
import { knowPeople } from '#tests/backend/support/companion/helpers-routing.ts';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HUB_KEY_FILE, type CompanionProjects } from '@agentlab/core/hub-companion';
import { projects } from '#backend/src/features/chats/index.ts';
import { hubApi } from '#backend/src/features/companions/index.ts';

// the Slack fake's colleagues: "Ali Example" and "Ali Khan"
const ALI = 'U_ALI';
const KEY = join(SECRETS, HUB_KEY_FILE);

function profiles(rows: [root: string, title: string][]): void {
  projects.useProfiles(
    () =>
      new Map(
        rows.map(([root, title]) => [
          root,
          { title, root, names: new Set([title.toLowerCase()]), repos: new Set<string>(), vocab: new Set<string>() },
        ]),
      ),
  );
}

let app: ReturnType<typeof hubApi.build>;

beforeEach(async () => {
  await fresh();
  await knowPeople();
  profiles([
    ['/workspace/platform', 'platform'],
    ['/workspace/shop-src', 'Shop'],
  ]);
  setSettings({ default_project: '/workspace/platform', access: [ALI], person_projects: {} });
  writeFileSync(KEY, 'k'.repeat(64));
  app = hubApi.build();
});
afterEach(async () => {
  await app.close();
  rmSync(KEY, { force: true });
  projects.useProfiles(null);
});

const authorization = `Bearer ${'k'.repeat(64)}`;

async function give(person: string, project: string): Promise<[number, string]> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/hub/project',
    headers: { authorization },
    payload: { person, project },
  });
  const body = res.json<{ message?: string; error?: string }>();
  return [res.statusCode, body.message ?? body.error ?? ''];
}

async function choices(): Promise<CompanionProjects> {
  const res = await app.inject({ url: '/api/hub/projects', headers: { authorization } });
  return res.json<CompanionProjects>();
}

test('a project by its title, folder or path, and auto takes it back', async () => {
  for (const wanted of ['shop', 'shop-src', '/workspace/shop-src/']) {
    expect(await give(ALI, wanted)).toEqual([200, "Ali's requests now open in Shop."]);
  }
  expect(await choices()).toEqual({
    projects: [
      { root: '/workspace/platform', title: 'platform' },
      { root: '/workspace/shop-src', title: 'Shop' },
    ],
    people: { [ALI]: '/workspace/shop-src' },
  });
  expect(await give('@Ali Example', 'auto')).toEqual([200, "Ali's requests are automatic again."]);
  expect((await choices()).people).toEqual({});
});

test('an unknown project is refused with the titles, and nothing changes', async () => {
  expect(await give('Ali Example', 'blog')).toEqual([422, 'No project is called "blog". Projects: platform, Shop.']);
  expect(config.stored('person_projects')).toEqual({});
});

test('of two with a name, the one who may ask is meant', async () => {
  expect(await give('li', 'shop')).toEqual([200, "Ali's requests now open in Shop."]);
  setSettings({ default_project: '/workspace/platform', access: [], person_projects: {} });
  const [status, why] = await give('li', 'shop');
  expect([status, why.includes('Ali Khan'), why.includes('Say which by their id.')]).toEqual([422, true, true]);
  expect(config.stored('person_projects')).toEqual({});
});

test('someone without access is told so; nobody and the owner are refused', async () => {
  const said = "Ali Khan's requests now open in Shop. Ali Khan can't ask me for things yet.";
  expect(await give('Ali Khan', 'shop')).toEqual([200, said]);
  expect((await give('Nobody Here', 'shop'))[0]).toBe(422);
  expect(await give(OWNER, 'shop')).toEqual([422, 'That is you: a project is set for someone else’s requests.']);
});

test('a project gone from T3 is still named, so the hub can say it is gone', async () => {
  await give(ALI, 'shop');
  profiles([['/workspace/platform', 'platform']]);
  const { projects: listed, people } = await choices();
  expect(people[ALI]).toBe('/workspace/shop-src');
  expect(listed.map((p) => p.root)).toEqual(['/workspace/platform']);
});

test('without the hub key nothing is read or set', async () => {
  expect((await app.inject({ url: '/api/hub/projects' })).statusCode).toBe(401);
  const set = await app.inject({ method: 'POST', url: '/api/hub/project', payload: { person: ALI, project: 'shop' } });
  expect(set.statusCode).toBe(401);
});
