// agentctl public ls | rm: through the host API, never the watcher's files.
import { expect, test } from 'bun:test';
import type { PublicRouteView } from '@agentlab/contracts/host';
import * as publicops from '../src/publicops.ts';

const route: PublicRouteView = {
  agent: 'sara',
  name: 'app',
  port: 8080,
  path: '',
  url: 'https://app-sara.example.com',
  at: 1,
  status: 'pending',
  live: false,
  why: "waiting for sara@example.com's approval",
};

function fakeApi(routes: PublicRouteView[]) {
  const removed: unknown[] = [];
  const api = {
    publicRoutes: async () => {
      await Promise.resolve();
      return { routes };
    },
    publicRemove: async (input: { agent: string; name: string; by: string }) => {
      await Promise.resolve();
      removed.push(input);
      const ok = routes.some((r) => r.agent === input.agent && r.name === input.name);
      return { ok, message: ok ? `${input.name} of ${input.agent} is no longer public` : 'no such route' };
    },
  };
  return { api: api as unknown as Parameters<typeof publicops.list>[1], removed };
}

test('ls lists every route with where it stands; rm takes one off as agentctl', async () => {
  const { api, removed } = fakeApi([route, { ...route, name: 'web', status: 'approved', live: true, why: '' }]);
  expect((await publicops.list('/nowhere', api)).routes.map((r) => r.name)).toEqual(['app', 'web']);
  expect(await publicops.remove('/nowhere', 'sara', 'app', api)).toMatchObject({ ok: true });
  expect(removed).toEqual([{ agent: 'sara', name: 'app', by: 'agentctl' }]);
  const refused = await publicops.remove('/nowhere', 'sara', 'nope', api).then(
    () => null,
    (error: unknown) => error as Error,
  );
  expect(refused?.message).toBe('no such route');
});
