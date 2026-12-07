import { describe, expect, test } from 'bun:test';
import {
  checkExpose,
  liveRoutes,
  ownNames,
  patternProblems,
  pathRule,
  scopeProblems,
  PUBLIC_ENTRYPOINT,
  publicEdge,
  publicEdgeText,
  routeHost,
  STRIPPED,
  T3_HOOKS,
  TRAVERSAL,
  wildcards,
  withoutRoute,
  withRoute,
  zoneFor,
  type PublicRoute,
} from './public.ts';
import { exampleCluster } from './testing.ts';

const FLAT = '{name}-{agent}.example-pub.com';
const NESTED = '{name}.{agent}.pub.example-pub.com';

function cluster(hostname = FLAT, enabled = true) {
  const c = exampleCluster();
  return { ...c, public: { enabled, zone: 'example-pub.com', hostname } };
}

type Rec = Record<string, Record<string, Record<string, unknown>>>;
const http = (doc: Record<string, unknown>): Rec['x'] => (doc as Rec)['http'] ?? {};

describe('hostname patterns', () => {
  test('flat and nested patterns are accepted', () => {
    expect(patternProblems(FLAT, 'example-pub.com')).toEqual([]);
    expect(patternProblems(NESTED, 'example-pub.com')).toEqual([]);
    expect(patternProblems('{agent}--{name}.example-pub.com', 'example-pub.com')).toEqual([]);
  });

  test('bad patterns name the problem', () => {
    expect(patternProblems('', 'example-pub.com').join(',')).toContain('required');
    expect(patternProblems('{name}.example-pub.com', 'example-pub.com').join(',')).toContain('once each');
    expect(patternProblems('{name}{name}-{agent}.example-pub.com', 'example-pub.com').join(',')).toContain('once each');
    expect(patternProblems('{agent}.{name}.example-pub.com', 'example-pub.com').join(',')).toContain('first label');
    expect(patternProblems('{name}x{agent}.example-pub.com', 'example-pub.com').join(',')).toContain('"-" between');
    expect(patternProblems('{name}-{agent}.other.org', 'example-pub.com').join(',')).toContain(
      'must end in .example-pub.com',
    );
    expect(patternProblems('{name}-{agent}.Example.com', 'example-pub.com').join(',')).toContain('lowercase');
    expect(patternProblems('{name}-{agent}', '').join(',')).toContain('host name under the zone');
  });

  test('the zone defaults to the Cloudflare zone, else the last two labels', () => {
    expect(zoneFor(NESTED, 'example-pub.com')).toBe('example-pub.com');
    expect(zoneFor('{name}-{agent}.example.co', 'other.org')).toBe('example.co');
  });

  test('hosts for both patterns', () => {
    expect(routeHost(FLAT, 'sara', 't3')).toBe('t3-sara.example-pub.com');
    expect(routeHost(NESTED, 'sara', 't3')).toBe('t3.sara.pub.example-pub.com');
  });

  test('wildcards: one for a flat pattern, one per agent for a nested one; none when off', () => {
    expect(wildcards(cluster(FLAT))).toEqual(['*.example-pub.com']);
    expect(wildcards(cluster(NESTED))).toEqual([
      '*.adam.pub.example-pub.com',
      '*.sara-side.pub.example-pub.com',
      '*.sara.pub.example-pub.com',
    ]);
    expect(wildcards(cluster(FLAT, false))).toEqual([]);
  });
});

describe('cookie scope', () => {
  const ids = ['sara', 'adam'];
  const names = ['agents.example.com', 'agents-hub.example.com', 'sara-t3.example.com', 'auth.example.com'];

  test("a pattern whose parent is, is above or is below one of the cluster's names is refused", () => {
    // example.com is above every name of the cluster
    expect(scopeProblems('{name}-{agent}.example.com', 'example.com', ids, names).join(',')).toContain('separate zone');
    // equal, and below
    expect(scopeProblems('{name}-{agent}.agents.example.com', '', ids, names)).toHaveLength(1);
    expect(scopeProblems('{name}-{agent}.x.agents.example.com', '', ids, names)).toHaveLength(1);
    // nested: the parent is per agent
    expect(scopeProblems('{name}.{agent}.agents.example.com', '', ids, names)).toHaveLength(2);
    // the zone counts too: a nested app may set a cookie for it
    expect(scopeProblems('{name}.{agent}.pub.example.com', 'example.com', ids, names)).toHaveLength(1);
    expect(scopeProblems('{name}.{agent}.agents.example.com', '', ids, ['sara.agents.example.com'])).toHaveLength(1);
  });

  test('each name the cluster owns counts, including tinyauth, Coolify and Bark', () => {
    for (const own of [
      'hub.example-pub.com',
      'tiny.example-pub.com',
      'coolify.example-pub.com',
      'bark.example-pub.com',
    ])
      expect(scopeProblems(FLAT, 'example-pub.com', ids, [own]), own).toHaveLength(1);
  });

  test('a zone of its own is fine, flat or nested', () => {
    expect(scopeProblems(FLAT, 'example-pub.com', ids, names)).toEqual([]);
    expect(scopeProblems(NESTED, 'example-pub.com', ids, names)).toEqual([]);
    expect(scopeProblems('{name}-{agent}.example.org', 'example.org', ids, names)).toEqual([]);
  });

  test('ownNames: every name of the cluster, once, and Bark when given', () => {
    const c = exampleCluster();
    c.coolify_domain = 'coolify.example.com';
    c.auth.tinyauth.domain = 'auth.example.com';
    expect(ownNames(c)).toEqual([
      'agents.example.com',
      'agents-hub.example.com',
      'coolify.example.com',
      'auth.example.com',
      'sara-t3.example.com',
      'sara-side-t3.example.com',
      'adam-t3.example.com',
    ]);
    expect(ownNames(c, 'bark.example.com')).toContain('bark.example.com');
  });

  test('checkExpose refuses tinyauth and Coolify names as hosts', () => {
    const c = cluster('{name}-{agent}.example-pub.com');
    c.coolify_domain = 'app-sara.example-pub.com';
    expect(checkExpose(c, 'sara', { name: 'app', port: 8080 }, []).ok).toBe(false);
    const t = cluster('{name}-{agent}.example-pub.com');
    t.auth = { ...t.auth, tinyauth: { domain: 'app-sara.example-pub.com' } };
    expect(checkExpose(t, 'sara', { name: 'app', port: 8080 }, []).ok).toBe(false);
  });
});

describe('path prefixes', () => {
  test('whole segments: /webhook never matches /webhook-admin', () => {
    expect(pathRule('/webhook')).toBe('(Path(`/webhook`) || PathPrefix(`/webhook/`))');
    expect(pathRule('/webhook/')).toBe('(Path(`/webhook`) || PathPrefix(`/webhook/`))');
    expect(pathRule('/')).toBe('PathPrefix(`/`)');
    const doc = http(
      publicEdge(cluster(), [{ agent: 'sara', name: 'api', port: 3000, path: '/webhook', at: 1, status: 'approved' }]),
    );
    const rule = String((doc['routers']?.['public-sara_api'] as { rule?: string } | undefined)?.rule);
    expect(rule).toContain('(Path(`/webhook`) || PathPrefix(`/webhook/`)) && !PathRegexp(');
    expect(rule).not.toContain('PathPrefix(`/webhook`)');
  });
});

describe('checkExpose', () => {
  const ask = (agent: string, name: string, port: number, routes: PublicRoute[] = [], path?: string, c = cluster()) =>
    checkExpose(c, agent, { name, port, path }, routes, 1);

  test('a valid request gives the agent its own host', () => {
    const got = ask('sara', 'app', 8080);
    expect(got).toEqual({
      ok: true,
      host: 'app-sara.example-pub.com',
      route: { agent: 'sara', name: 'app', port: 8080, path: '', at: 1, status: 'pending' },
    });
  });

  test("T3's port is public only for its webhooks", () => {
    const got = ask('sara', 't3', 3773);
    expect(got.ok && got.route.path).toBe(T3_HOOKS);
    expect(ask('sara', 't3', 3773, [], '/').ok).toBe(false);
    expect(ask('sara', 't3', 3773, [], '/api/hooks/github').ok).toBe(true);
  });

  test("the agent's own services and bad ports are refused", () => {
    for (const port of [8790, 6080, 7681, 5900, 9222, 3456, 8792]) {
      const got = ask('sara', 'x', port);
      expect(!got.ok && got.why).toContain('never public');
    }
    for (const port of [0, 65536, 1.5]) expect(ask('sara', 'x', port).ok).toBe(false);
  });

  test('names are DNS-safe and length-limited; flat patterns take no dash', () => {
    for (const name of ['', 'UP', 'a_b', '-a', 'a'.repeat(25), '../x']) expect(ask('sara', name, 8080).ok).toBe(false);
    const dashed = ask('sara', 'my-app', 8080);
    expect(!dashed.ok && dashed.why).toContain('dash');
    expect(ask('sara', 'my-app', 8080, [], undefined, cluster(NESTED)).ok).toBe(true);
  });

  test('paths must be a plain prefix', () => {
    expect(ask('sara', 'x', 8080, [], 'hooks').ok).toBe(false);
    expect(ask('sara', 'x', 8080, [], '/a b').ok).toBe(false);
    expect(ask('sara', 'x', 8080, [], '/webhook').ok).toBe(true);
    for (const bad of ['/api/hooks/../', '/a/./b', '/..', '/a/..'])
      expect(ask('sara', 'x', 8080, [], bad).ok, bad).toBe(false);
    expect(ask('sara', 'x', 8080, [], '/a..b/.well-known').ok).toBe(true);
  });

  test('off, or an unknown agent: refused', () => {
    expect(ask('sara', 'x', 8080, [], undefined, cluster(FLAT, false)).ok).toBe(false);
    expect(ask('nobody', 'x', 8080).ok).toBe(false);
  });

  test("agent A cannot take B's host, and the same name is each agent's own", () => {
    const bs = [{ agent: 'adam', name: 'app', port: 8080, path: '', at: 1, status: 'approved' as const }];
    // with a dashed agent id, a flat pattern still can't make another agent's host: names have no dash
    const mine = ask('sara', 'app', 9000, bs);
    expect(mine.ok && mine.host).toBe('app-sara.example-pub.com');
    // sara-side's x-sara-side.example-pub.com can't be made by sara (name "x-side"): flat names take no dash
    const theirs = [{ agent: 'sara-side', name: 'x', port: 8080, path: '', at: 1, status: 'approved' as const }];
    expect(ask('sara', 'x-side', 8080, theirs).ok).toBe(false);
    // the same host anyway (another pattern) is refused: first come, first served, never taken over
    const loose = cluster('{name}.{agent}.example-pub.com');
    const held = [{ agent: 'adam', name: 'app', port: 8080, path: '', at: 1, status: 'approved' as const }];
    expect(ask('adam', 'app', 9000, held, undefined, loose).ok).toBe(true); // its own: replaced
  });

  test("the cluster's own names are refused", () => {
    const c = { ...cluster('{name}-{agent}.example-pub.com') };
    c.agents = c.agents.map((a) => ({ ...a, pair_host: a.id === 'sara' ? 'app-sara.example-pub.com' : a.pair_host }));
    expect(checkExpose(c, 'sara', { name: 'app', port: 8080 }, []).ok).toBe(false);
  });

  test('an agent has at most 20 routes', () => {
    const routes = Array.from({ length: 20 }, (_, i) => ({
      agent: 'sara',
      name: `r${i}`,
      port: 8000 + i,
      path: '',
      at: i,
      status: 'approved' as const,
    }));
    expect(ask('sara', 'one', 9000, routes).ok).toBe(false);
    expect(ask('sara', 'r3', 9000, routes).ok).toBe(true); // a replacement is no new route
  });

  test('withRoute replaces by agent and name; withoutRoute removes only that agent', () => {
    const a = { agent: 'sara', name: 'app', port: 1, path: '', at: 1, status: 'approved' as const };
    const b = { agent: 'adam', name: 'app', port: 2, path: '', at: 2, status: 'approved' as const };
    const routes = withRoute(withRoute([a], b), { ...a, port: 3 });
    expect(routes.map((r) => [r.agent, r.port])).toEqual([
      ['adam', 2],
      ['sara', 3],
    ]);
    expect(withoutRoute(routes, 'sara', 'app')).toEqual([b]);
  });
});

describe('the edge routes', () => {
  const routes: PublicRoute[] = [
    { agent: 'sara', name: 't3', port: 3773, path: T3_HOOKS, at: 1, status: 'approved' as const },
    { agent: 'adam', name: 'demo', port: 8080, path: '', at: 2, status: 'approved' as const },
    { agent: 'gone', name: 'x', port: 8080, path: '', at: 3, status: 'approved' as const },
    { agent: 'sara', name: 'bad', port: 7681, path: '', at: 4, status: 'approved' as const },
  ];

  test('only on the public entrypoint, gate headers stripped, to the agent itself', () => {
    const doc = http(publicEdge(cluster(), routes));
    expect(Object.keys(doc['routers'] ?? {})).toEqual(['public-sara_t3', 'public-adam_demo']);
    for (const r of Object.values(doc['routers'] ?? {})) {
      expect((r as Record<string, unknown>)['entryPoints']).toEqual([PUBLIC_ENTRYPOINT]);
      expect((r as Record<string, unknown>)['middlewares']).toEqual(['public-strip']);
    }
    expect(doc['routers']?.['public-sara_t3']).toMatchObject({
      rule: `Host(\`t3-sara.example-pub.com\`) && (Path(\`/api/hooks\`) || PathPrefix(\`/api/hooks/\`)) && !PathRegexp(\`${TRAVERSAL}\`)`,
    });
    expect(doc['routers']?.['public-adam_demo']).toMatchObject({ rule: 'Host(`demo-adam.example-pub.com`)' });
    expect(doc['services']?.['public-adam_demo']).toEqual({
      loadBalancer: { servers: [{ url: 'http://agent-adam:8080' }], passHostHeader: true },
    });
    const strip = doc['middlewares']?.['public-strip'] as { headers: { customRequestHeaders: Record<string, string> } };
    expect(Object.keys(strip.headers.customRequestHeaders)).toEqual(STRIPPED);
    expect(Object.values(strip.headers.customRequestHeaders).every((v) => v === '')).toBe(true);
  });

  test('cookies and every identity header of the other auth layers are stripped', () => {
    for (const h of [
      'Cookie',
      'Remote-User',
      'Remote-Email',
      'Remote-Name',
      'Remote-Groups',
      'Cf-Access-Jwt-Assertion',
      'Cf-Access-Authenticated-User-Email',
      'Tailscale-User-Login',
      'Tailscale-User-Name',
      'Tailscale-User-Profile-Pic',
      'X-Agentlab-Proof',
    ])
      expect(STRIPPED, h).toContain(h);
  });

  test('a prefix route refuses dot segments and encoded dots, slashes and backslashes (Traefik 3.3 forwards them)', () => {
    const guard = new RegExp(TRAVERSAL.replace('(?i)', ''), 'i');
    for (const bad of [
      '/api/hooks/../../api/x',
      '/api/hooks/./x',
      '/api/hooks/..',
      '/api/hooks/%2e%2e/x',
      '/api/hooks/%2E%2E/x',
      '/api/hooks/..%2fapi',
      '/api/hooks/a%5c..%5cb',
      '/api/hooks/a\\..\\b',
    ])
      expect(guard.test(bad), bad).toBe(true);
    for (const ok of [
      '/api/hooks/abc',
      '/api/hooks/scheduled-task:abc/TOKEN',
      '/api/hooks/a..b',
      '/api/hooks/.well-known/x',
    ])
      expect(guard.test(ok), ok).toBe(false);
  });

  test('nested hosts; off means no routes; the older of a clash wins', () => {
    expect(liveRoutes(cluster(NESTED), routes).map((r) => r.url)).toEqual([
      'https://t3.sara.pub.example-pub.com/api/hooks/',
      'https://demo.adam.pub.example-pub.com',
    ]);
    expect(Object.keys(http(publicEdge(cluster(FLAT, false), routes))['routers'] ?? {})).toEqual([]);
    const clash = [
      { agent: 'sara', name: 'a', port: 1, path: '', at: 5, status: 'approved' as const },
      { agent: 'sara', name: 'a', port: 2, path: '', at: 1, status: 'approved' as const },
    ];
    expect(liveRoutes(cluster(), clash).map((r) => r.route.port)).toEqual([2]);
  });

  test('the file is JSON (so YAML) with a header', () => {
    const text = publicEdgeText(cluster(), routes);
    expect(text.startsWith('# GENERATED')).toBe(true);
    expect(JSON.parse(text.slice(text.indexOf('\n') + 1))).toEqual(publicEdge(cluster(), routes));
  });
});
