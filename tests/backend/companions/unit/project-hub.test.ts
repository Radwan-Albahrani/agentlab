// The hub's "Project" row: only the companion's owner reads or sets it, and the companion answers.
import { beforeEach, expect, test } from 'bun:test';
import { get, post, proved, testHub, editCluster, type TestHub } from '#tests/backend/support/hub/harness.ts';

const OWNER = proved('admin@example.com');
const ADMIN = proved('boss@example.com'); // an admin, but not the person it works for
const SHOP = { root: '/workspace/shop', title: 'Shop' };

let t: TestHub;
beforeEach(() => {
  t = testHub();
  t.up.companionProjects['scout'] = { projects: [SHOP], people: {} };
  editCluster(t, (conf) => {
    (conf['auth'] as Record<string, unknown>)['admins'] = ['admin@example.com', 'boss@example.com'];
  });
});

const read = async (who = OWNER): Promise<[number, unknown]> => {
  const a = await get(t, '/api/companions/scout/projects', who);
  return [a.status, a.json];
};

async function set(person: string, project: string, who = OWNER): Promise<[number, unknown]> {
  const a = await post(t, '/api/companions/scout/project', { person, project }, who);
  const body = a.json as { message?: unknown; error?: unknown };
  return [a.status, body.message ?? body.error];
}

test('the owner gives a person a project, sees it, and takes it back', async () => {
  expect(await set('U_ALEX', SHOP.root)).toEqual([200, 'Now in Shop.']);
  expect(await read()).toEqual([200, { projects: [SHOP], people: { U_ALEX: SHOP.root } }]);
  expect(await set('U_ALEX', 'auto')).toEqual([200, 'Automatic again.']);
  expect((await read())[1]).toEqual({ projects: [SHOP], people: {} });
});

test("the companion's refusal is said, and a companion that is down says so on the read", async () => {
  expect(await set('U_ALEX', '/workspace/gone')).toEqual([400, 'No project is called "/workspace/gone".']);
  t.up.down.add('companion:scout');
  expect(await read()).toEqual([200, { projects: [], people: {}, problem: 'scout is not reachable right now.' }]);
});

test('an admin who is not its owner neither reads nor sets it', async () => {
  expect((await read(ADMIN))[0]).toBe(403);
  expect((await set('U_ALEX', SHOP.root, ADMIN))[0]).toBe(403);
  expect(t.up.companionProjects['scout']?.people).toEqual({});
});
