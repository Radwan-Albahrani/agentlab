import { describe, expect, test } from 'bun:test';
import { argsFit, trustOf, type Mcp } from './mcp.ts';
import { contains, deploys, prInfo, prRef, releaseSeen, type Gh } from './release.ts';

// GitHub as the gh CLI answers: each call matched by a piece of its arguments.
function fakeGh(routes: Record<string, unknown>): Gh & { asked: string[] } {
  const asked: string[] = [];
  const gh = (args: string[]) => {
    const line = args.join(' ');
    asked.push(line);
    const key = Object.keys(routes).find((k) => line.includes(k));
    if (key === undefined) return Promise.resolve({ code: 1, out: 'Not Found' });
    const v = routes[key];
    return Promise.resolve({ code: 0, out: typeof v === 'string' ? v : JSON.stringify(v) });
  };
  return Object.assign(gh, { asked });
}

const noMcp: Mcp = {
  tools: () => Promise.reject(new Error('no')),
  call: () => Promise.reject(new Error('no')),
  close: () => Promise.resolve(),
};

describe('release detection', () => {
  test('a PR link or owner/repo#N', () => {
    expect(prRef('look at https://github.com/acme/api/pull/123 please')).toEqual({ repo: 'acme/api', number: 123 });
    expect(prRef('acme/api#7')).toEqual({ repo: 'acme/api', number: 7 });
    expect(prRef('the payments PR')).toBeUndefined();
  });

  test('each GitHub signal lists its production deploys, newest first', async () => {
    const gh = fakeGh({
      'deployments?environment=production': [
        { id: 2, sha: 'b' },
        { id: 1, sha: 'a' },
      ],
      'deployments/2/statuses': [{ state: 'in_progress' }],
      'deployments/1/statuses': [{ state: 'success', created_at: '2027-01-15T08:00:00Z' }],
      'workflows/deploy.yml/runs?branch=main&status=success': {
        workflow_runs: [{ head_sha: 'w', updated_at: '2027-01-15T09:00:00Z', run_number: 40 }],
      },
      'releases?per_page': [
        { tag_name: 'v2', published_at: '2027-01-15T10:00:00Z' },
        { tag_name: 'v2-rc', prerelease: true },
      ],
      'commits/v2': { sha: 'r' },
      // newest by commit date, whatever their names (an annotated tag points at its commit through a tag object)
      'api graphql': {
        data: {
          repository: {
            refs: {
              nodes: [
                { name: 'deploy-9', target: { oid: 't9', committedDate: '2027-01-15T10:00:00Z' } },
                { name: 'deploy-10', target: { target: { oid: 't10', committedDate: '2027-01-15T11:00:00Z' } } },
              ],
            },
          },
        },
      },
    });
    expect(await deploys(gh, noMcp, 'acme/api', { kind: 'github-deployment', environment: 'production' })).toEqual([
      { sha: 'a', at: Date.parse('2027-01-15T08:00:00Z') / 1000, label: 'deployment 1 to production' },
    ]);
    expect(
      (await deploys(gh, noMcp, 'acme/api', { kind: 'workflow', workflow: 'deploy.yml', branch: 'main' }))[0]?.label,
    ).toBe('deploy.yml run 40');
    expect((await deploys(gh, noMcp, 'acme/api', { kind: 'github-release' })).map((d) => d.sha)).toEqual(['r']);
    expect((await deploys(gh, noMcp, 'acme/api', { kind: 'tag', prefix: 'deploy-' })).map((d) => d.sha)).toEqual([
      't10',
      't9',
    ]);
  });

  test('the PR as GitHub shows it: its stages, review and checks, author, draft and head', async () => {
    const gh = fakeGh({
      'pr view 7': {
        title: 'Faster board',
        url: 'https://github.com/acme/api/pull/7',
        state: 'OPEN',
        mergeCommit: null,
        files: [{ path: 'src/board.ts' }],
        createdAt: '2027-01-15T08:00:00Z',
        mergedAt: null,
        reviewDecision: 'APPROVED',
        statusCheckRollup: [{ conclusion: 'SUCCESS' }, { status: 'IN_PROGRESS' }],
        author: { login: 'sam' },
        isDraft: true,
        headRefOid: 'h1',
      },
    });
    expect(await prInfo(gh, 'acme/api', 7)).toMatchObject({
      openedAt: Date.parse('2027-01-15T08:00:00Z') / 1000,
      mergedAt: 0,
      review: 'approved',
      checks: 'pending',
      author: 'sam',
      draft: true,
      head: 'h1',
    });
  });

  test('a connected tool that lists deploys counts too', async () => {
    const mcp: Mcp = {
      ...noMcp,
      call: () =>
        Promise.resolve({
          content: [
            { type: 'text', text: JSON.stringify({ releases: [{ ref: 'abc', finished: '2027-01-15T08:00:00Z' }] }) },
          ],
        }),
    };
    const got = await deploys(fakeGh({}), mcp, 'acme/api', {
      kind: 'mcp',
      server: 'errors',
      tool: 'find_releases',
      args: {},
      rows: ['releases'],
      sha: ['ref'],
      at: ['finished'],
    });
    expect(got).toEqual([{ sha: 'abc', at: Date.parse('2027-01-15T08:00:00Z') / 1000, label: 'errors deploy' }]);
  });

  test('a deploy counts when it contains the merge commit; a newer one without it is a rollback', async () => {
    const gh = fakeGh({
      'compare/m...d1': 'ahead\n',
      'compare/m...d0': 'behind\n',
      'deployments?environment=production': [{ id: 5, sha: 'd0' }],
      'deployments/5/statuses': [{ state: 'success', created_at: '2027-01-15T12:00:00Z' }],
    });
    expect([
      await contains(gh, 'acme/api', 'm', 'd1'),
      await contains(gh, 'acme/api', 'm', 'd0'),
      await contains(gh, 'acme/api', 'm', 'm'),
    ]).toEqual([true, false, true]);
    const signal = { kind: 'github-deployment', environment: 'production' } as const;
    expect(await releaseSeen(gh, noMcp, 'acme/api', signal, 'm', false)).toEqual({
      kind: 'waiting',
      saw: 'newest is deployment 5 to production (d0), without it',
    });
    expect((await releaseSeen(gh, noMcp, 'acme/api', signal, 'm', true)).kind).toBe('rolled_back');
  });

  test('GitHub not answering the compare is no rollback: it throws, and the poll tries again', async () => {
    const gh = fakeGh({
      'deployments?environment=production': [{ id: 5, sha: 'd2' }],
      'deployments/5/statuses': [{ state: 'success', created_at: '2027-01-15T12:00:00Z' }],
    }); // compare/m...d2 answers "Not Found" with a failing exit, as a rate limit does
    const refused = (p: Promise<unknown>) =>
      p.then(
        () => '',
        (e: unknown) => (e instanceof Error ? e.message : ''),
      );
    expect(await refused(contains(gh, 'acme/api', 'm', 'd2'))).toContain('GitHub did not compare');
    const signal = { kind: 'github-deployment', environment: 'production' } as const;
    expect(await refused(releaseSeen(gh, noMcp, 'acme/api', signal, 'm', true))).toContain('GitHub did not compare');
  });
});

describe("a tool takes the monitor's arguments", () => {
  const tool = {
    name: 'query',
    inputSchema: {
      type: 'object',
      properties: {
        apl: { type: 'string' },
        startTime: { type: 'string' },
        limit: { type: 'integer' },
        fields: { type: 'array' },
      },
      required: ['apl'],
    },
  };

  test('code calls a tool marked read-only, or one the owner approved; one marked destructive never', () => {
    const t = (annotations: { readOnlyHint?: boolean; destructiveHint?: boolean } | undefined) => ({
      name: 'x',
      annotations,
    });
    expect([
      trustOf(t({ readOnlyHint: true }), false),
      trustOf(t(undefined), false),
      trustOf(t(undefined), true),
      trustOf(t({ readOnlyHint: false }), true),
      trustOf(t({ destructiveHint: true }), true),
      trustOf(t({ readOnlyHint: true, destructiveHint: true }), true),
    ]).toEqual(['read_only', 'asks', 'approved', 'approved', 'refused', 'refused']);
  });

  test('known properties of fitting types, the required ones given; a lone numeric placeholder stands for a number', () => {
    expect(argsFit(tool, { apl: 'x', startTime: '{{start}}', limit: '{{minutes}}', fields: ['a'] })).toBe('');
    expect(argsFit(tool, { apl: 'x', query: 'y' })).toBe('query takes no `query`');
    expect(argsFit(tool, { apl: 'x', limit: 'ten' })).toBe("query's `limit` takes integer");
    expect(argsFit(tool, { startTime: '{{start}}' })).toBe('query needs `apl`');
  });
});
