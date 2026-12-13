import { describe, expect, test } from 'bun:test';
import {
  embedUrl,
  goMessage,
  hubPathFromRoute,
  needsCount,
  normalizeHubPath,
  parseConfig,
  parseHubMessage,
  parseThreadLinks,
  pickEnvironment,
  placeOfPath,
  routeFromHubPath,
  themeMessage,
} from '#t3-frontend/overlay/apps/web/src/agentlab/bridge.logic.ts';

const HUB = 'https://hub.example.test';

describe('config', () => {
  test('keeps the hub origin and the version', () => {
    expect(parseConfig({ hub: 'https://hub.example.test/some/path', version: '1.2.3' })).toEqual({
      hub: HUB,
      version: '1.2.3',
    });
  });

  test('refuses a missing file, a missing hub and a hub that is not http(s)', () => {
    expect(parseConfig(null)).toBeNull();
    expect(parseConfig({})).toBeNull();
    expect(parseConfig({ hub: 42 })).toBeNull();
    expect(parseConfig({ hub: 'not a url' })).toBeNull();
    expect(parseConfig({ hub: 'data:text/html,hello' })).toBeNull();
  });
});

describe('hub paths', () => {
  test('only a path on the hub passes', () => {
    expect(normalizeHubPath('/docket/KEY-1')).toBe('/docket/KEY-1');
    expect(normalizeHubPath('/')).toBe('/');
    expect(normalizeHubPath('//evil.test')).toBeNull();
    expect(normalizeHubPath('https://evil.test/')).toBeNull();
    expect(normalizeHubPath('docket')).toBeNull();
    expect(normalizeHubPath('/a\\b')).toBeNull();
    expect(normalizeHubPath('/a#frag')).toBeNull();
    expect(normalizeHubPath('/a\nb')).toBeNull();
    expect(normalizeHubPath(7)).toBeNull();
  });

  test('the embed flag is the frame URL’s, not the path’s', () => {
    expect(normalizeHubPath('/docket?embed=t3&view=board')).toBe('/docket?view=board');
    expect(embedUrl(HUB, '/docket?view=board')).toBe(`${HUB}/docket?view=board&embed=t3`);
    expect(embedUrl(HUB, '/')).toBe(`${HUB}/?embed=t3`);
    expect(embedUrl(HUB, '//evil.test')).toBe(`${HUB}/?embed=t3`);
  });

  test('a hub path and a T3 route map to each other', () => {
    expect(routeFromHubPath('/')).toEqual({ splat: '', q: undefined });
    expect(routeFromHubPath('/docket/KEY-1?view=board')).toEqual({ splat: 'docket/KEY-1', q: 'view=board' });
    expect(hubPathFromRoute('', undefined)).toBe('/');
    expect(hubPathFromRoute(undefined, undefined)).toBe('/');
    expect(hubPathFromRoute('docket/KEY-1', 'view=board')).toBe('/docket/KEY-1?view=board');
    for (const path of ['/', '/agents/a%2Fb', '/companions/x/channels/slack?tab=1']) {
      const route = routeFromHubPath(path);
      expect(hubPathFromRoute(route.splat, route.q)).toBe(path);
    }
  });

  test('a route that names another origin stays on the hub', () => {
    expect(hubPathFromRoute('/evil.test', undefined)).toBe('/evil.test');
  });

  test('the sidebar place of a path', () => {
    expect(placeOfPath('/')).toBe('needs');
    expect(placeOfPath('/docket/KEY-1')).toBe('docket');
    expect(placeOfPath('/agents/netzero/accounts')).toBe('agents');
    expect(placeOfPath('/companions/leafy')).toBe('companions');
    expect(placeOfPath('/channels/1')).toBe('companions');
    expect(placeOfPath('/people')).toBe('people');
    expect(placeOfPath('/storage')).toBe('system');
    expect(placeOfPath('/unknown')).toBeNull();
  });
});

describe('messages from the hub', () => {
  const from = (data: unknown, origin = HUB) => parseHubMessage(data, origin, HUB);

  test('only the hub’s origin is heard', () => {
    expect(from({ source: 'agentlab', type: 'ready' })).toEqual({ type: 'ready' });
    expect(from({ source: 'agentlab', type: 'ready' }, 'https://evil.test')).toBeNull();
    expect(from({ source: 'agentlab', type: 'ready' }, 'null')).toBeNull();
  });

  test('a message of another source, type or shape is dropped', () => {
    expect(from({ source: 'other', type: 'ready' })).toBeNull();
    expect(from({ type: 'ready' })).toBeNull();
    expect(from({ source: 'agentlab', type: 'unknown' })).toBeNull();
    expect(from('ready')).toBeNull();
    expect(from(null)).toBeNull();
  });

  test('navigate carries a hub path', () => {
    expect(from({ source: 'agentlab', type: 'navigate', path: '/docket?embed=t3' })).toEqual({
      type: 'navigate',
      path: '/docket',
    });
    expect(from({ source: 'agentlab', type: 'navigate', path: 'https://evil.test' })).toBeNull();
  });

  test('open-thread needs a thread id', () => {
    expect(from({ source: 'agentlab', type: 'open-thread', threadId: 'abc-123', environmentId: 'env_1' })).toEqual({
      type: 'open-thread',
      threadId: 'abc-123',
      environmentId: 'env_1',
      t3Url: undefined,
    });
    expect(from({ source: 'agentlab', type: 'open-thread', threadId: 'a/b' })).toBeNull();
    expect(from({ source: 'agentlab', type: 'open-thread' })).toBeNull();
  });

  test('title and badge are bounded', () => {
    expect(from({ source: 'agentlab', type: 'title', title: '  Docket  ' })).toEqual({
      type: 'title',
      title: 'Docket',
    });
    expect(from({ source: 'agentlab', type: 'title', title: '' })).toBeNull();
    expect(from({ source: 'agentlab', type: 'title', title: '/docket' })).toBeNull();
    expect(from({ source: 'agentlab', type: 'title', title: 'x'.repeat(201) })).toBeNull();
    expect(from({ source: 'agentlab', type: 'badge', count: 3 })).toEqual({ type: 'badge', count: 3 });
    expect(from({ source: 'agentlab', type: 'badge', count: -1 })).toBeNull();
    expect(from({ source: 'agentlab', type: 'badge', count: 1.5 })).toBeNull();
    expect(from({ source: 'agentlab', type: 'badge', count: '3' })).toBeNull();
  });
});

describe('messages to the hub', () => {
  test('theme and go', () => {
    expect(themeMessage('dark')).toEqual({ source: 't3', type: 'theme', scheme: 'dark' });
    expect(goMessage('/docket')).toEqual({ source: 't3', type: 'go', path: '/docket' });
  });
});

describe('the environment of a thread', () => {
  const envs = [
    { environmentId: 'local', displayUrl: null },
    { environmentId: 'agent-a', displayUrl: 'https://agent-a.example.test/' },
    { environmentId: 'agent-b', displayUrl: 'agent-b.example.test:8443' },
  ];

  test('the one the hub names', () => {
    expect(pickEnvironment(envs, { environmentId: 'agent-b' }, 'local')).toBe('agent-b');
  });

  test('else the one at the agent’s T3 URL', () => {
    expect(pickEnvironment(envs, { t3Url: 'https://agent-a.example.test/some/page' }, 'local')).toBe('agent-a');
    expect(pickEnvironment(envs, { t3Url: 'https://agent-b.example.test:8443' }, 'local')).toBe('agent-b');
  });

  test('else the primary one, else the first', () => {
    expect(pickEnvironment(envs, { environmentId: 'gone' }, 'agent-a')).toBe('agent-a');
    expect(pickEnvironment(envs, {}, null)).toBe('local');
    expect(pickEnvironment([], {}, null)).toBeNull();
  });
});

describe('the hub’s answers', () => {
  test('the Needs-you count', () => {
    expect(needsCount({ attention: 4, agents: [] })).toBe(4);
    expect(needsCount({ attention: 0 })).toBe(0);
    expect(needsCount({ attention: 'x' })).toBeNull();
    expect(needsCount({ attention: -2 })).toBeNull();
    expect(needsCount(null)).toBeNull();
  });

  test('the pages a thread belongs to', () => {
    expect(
      parseThreadLinks({
        docket: { key: 'NZ-7', title: 'Fix it', path: '/docket/NZ-7' },
        task: { title: 'Weekly report', path: '/companions/leafy' },
      }),
    ).toEqual([
      { kind: 'docket', label: 'Docket NZ-7', title: 'Fix it', path: '/docket/NZ-7' },
      { kind: 'task', label: 'Companion task', title: 'Weekly report', path: '/companions/leafy' },
    ]);
    expect(parseThreadLinks({ task: { title: 'x', path: 'https://evil.test' } })).toEqual([]);
    expect(parseThreadLinks({})).toEqual([]);
    expect(parseThreadLinks(null)).toEqual([]);
  });
});
