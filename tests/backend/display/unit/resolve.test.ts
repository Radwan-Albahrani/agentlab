// Which route a request may use: its display keys must be on the page and in the viewer's scope, else it is not found
// (hidden, or about nothing that exists) or forbidden (in the cluster, but not theirs).
import { describe, expect, test } from 'bun:test';
import { viewerOf } from '@agentlab/platform/auth';
import { exampleCluster } from '@agentlab/platform/cluster/testing';
import { resolveRoute, shown, type Ctx } from '#backend/src/features/display/index.ts';
import { Forbidden, NotFound, OWN, route, type Route } from '#backend/src/entry/hub/routes.ts';

const cluster = exampleCluster();
const [first] = cluster.agents;
const mine = first?.id ?? '';
const theirs = cluster.agents.find((a) => a.owner.toLowerCase() !== first?.owner.toLowerCase())?.id ?? '';
const owner = first?.owner ?? '';
const admin = cluster.auth.admins[0] ?? '';

const table: readonly Route[] = [
  route('GET', '/api/agents/([\\w-]+)/files', OWN(), () => 'files'),
  route('GET', '/api/secrets', 'page.secrets', () => 'secrets'),
];

const ctx = (email: string, items: Record<string, string> = {}): Ctx => ({
  cluster,
  viewer: viewerOf(cluster, email),
  host: '',
  display: { presenting: false, items },
});

describe('resolveRoute', () => {
  test('a route its owner may use is found, with the groups of its path', () => {
    const [handler, groups] = resolveRoute(table, ctx(owner), 'GET', `/api/agents/${mine}/files`);
    expect(groups).toEqual([mine]);
    expect(handler({} as never, groups, {})).toBe('files');
  });

  test("another person's agent is forbidden, an agent that does not exist is not found", () => {
    expect(() => resolveRoute(table, ctx(owner), 'GET', `/api/agents/${theirs}/files`)).toThrow(Forbidden);
    expect(() => resolveRoute(table, ctx(owner), 'GET', '/api/agents/nobody/files')).toThrow(NotFound);
    expect(() => resolveRoute(table, ctx(owner), 'POST', `/api/agents/${mine}/files`)).toThrow(NotFound);
  });

  test('what the page hides is not found, and what only admins see is forbidden to the rest', () => {
    expect(() => resolveRoute(table, ctx(admin, { 'page.secrets': 'hide' }), 'GET', '/api/secrets')).toThrow(NotFound);
    expect(() => resolveRoute(table, ctx(owner), 'GET', '/api/secrets')).toThrow(Forbidden);
    expect(resolveRoute(table, ctx(admin), 'GET', '/api/secrets')[1]).toEqual([]);
  });

  test('shown asks the same of one key', () => {
    expect(shown(ctx(admin), 'page.secrets')).toBe(true);
    expect(shown(ctx(admin, { 'page.secrets': 'hide' }), 'page.secrets')).toBe(false);
    expect(shown(ctx(owner), 'page.secrets')).toBe(false);
  });
});
