// An agent's PR watch asks for the menu's Needs you number: a light count, kept like the agent's card, and an agent
// that hangs never holds the menu.
import { expect, spyOn, test } from 'bun:test';
import { DEFAULT_SETTINGS } from '@agentlab/core/models';
import { AgentsClient } from '#backend/src/features/agents/client.ts';

// An agent's Accounts app as fetch: the count it answers, or never an answer (only the request's own timeout ends it).
function agentApp(answer: () => number | 'hang') {
  const asked: string[] = [];
  const fetcher = ((input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    asked.push(new URL(url).pathname);
    const n = answer();
    if (n !== 'hang') return Promise.resolve(Response.json({ asks: n }));
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        reject(new Error('timed out'));
      });
    });
  }) as typeof fetch;
  return { fetcher, asked };
}

test('the count is asked of the light needs route, kept, and asked again after a watch is acted on', async () => {
  let n = 2;
  const app = agentApp(() => n);
  const agents = AgentsClient.make(
    () => 'http://agent-a:8790',
    () => 'key',
    app.fetcher,
  );
  expect(await agents.watchAsks('a')).toBe(2);
  n = 3;
  expect(await agents.watchAsks('a')).toBe(2); // kept: no second request
  expect(app.asked).toEqual(['/api/watches/needs']);
  await agents.watch('a', { act: { id: 'w', action: 'stop', by: '' } }).catch(() => '');
  expect(await agents.watchAsks('a')).toBe(3);
});

test('an agent that hangs answers its last count (0 at first) within the short timeout', async () => {
  const app = agentApp(() => 'hang');
  const agents = AgentsClient.make(
    () => 'http://agent-a:8790',
    () => 'key',
    app.fetcher,
  );
  agents.asksTimeoutMs = 50;
  const started = performance.now();
  expect(await agents.watchAsks('a')).toBe(0);
  expect(performance.now() - started).toBeLessThan(1000);
});

test("an agent's model tiers are read, and the owner's model settings saved whole, on its Accounts app", async () => {
  const seen: { method: string; path: string; body: unknown }[] = [];
  const view = { tiers: null, settings: DEFAULT_SETTINGS };
  const fetcher = ((input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    seen.push({
      method: init?.method ?? 'GET',
      path: url.pathname,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
    });
    return Promise.resolve(Response.json(view));
  }) as typeof fetch;
  const agents = AgentsClient.make(
    () => 'http://agent-a:8790',
    () => 'key',
    fetcher,
  );
  expect(await agents.get('a', 'models', {})).toEqual(view);
  const off = { ...DEFAULT_SETTINGS, enabled: false };
  await agents.post('a', 'saveModels', off);
  expect(seen).toEqual([
    { method: 'GET', path: '/api/models', body: null },
    { method: 'POST', path: '/api/models', body: off },
  ]);
});

test('what Home shows is asked at the start, and an open hours later has it at once while it is asked again', async () => {
  const asked: string[] = [];
  const group = { running: [], thread: '', model: '', turns: 0, last: 0, next: null, covered: [] };
  const answer = { asks: 1, watches: [], connectors: ['slack'], group, repoHours: {}, jobs: [] };
  let hangs = false;
  const fetcher = ((input: string | URL | Request) => {
    const path = new URL(String(input instanceof Request ? input.url : input)).pathname;
    asked.push(path);
    if (hangs) return new Promise<Response>(() => undefined);
    return Promise.resolve(Response.json(answer));
  }) as typeof fetch;
  const agents = AgentsClient.make(
    () => 'http://agent-a:8790',
    () => 'key',
    fetcher,
  );
  await agents.warm(['a']);
  const first = [...asked].sort();
  expect(first.length).toBe(4);
  const later = performance.now() + 9 * 3_600_000;
  spyOn(performance, 'now').mockImplementation(() => later);
  hangs = true;
  await agents.summary('a');
  expect(await agents.watchAsks('a')).toBe(1);
  expect((await agents.watches('a')).connectors).toEqual(['slack']);
  expect(await agents.jobs('a', 'failed')).toEqual([]);
  expect(asked.slice(4).sort()).toEqual(first);
});
