// [public]: agents' public URLs. Config, the edge and tunnel container it renders, and its Cloudflare setup on apply
// (its own tunnel and wildcard DNS) against a fake account.
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import {
  ownNames,
  PUBLIC_EDGE,
  PUBLIC_EDGE_FILE,
  PUBLIC_READY,
  PUBLIC_VIEW,
  readPublicReady,
  STRIPPED,
  TRAVERSAL,
  type PublicRoute,
} from '@agentlab/cluster';
import * as apply from '../src/apply.ts';
import * as cloudflare from '../src/cloudflare.ts';
import * as config from '../src/config.ts';
import * as render from '../src/render.ts';
import * as util from '../src/util.ts';
import { OUT, Plan } from '../src/util.ts';
import { FakeCloudflare } from './fake-cloudflare.ts';
import { at, BASE, ONE, problems, quiet, resolve, tempDir } from './helpers.ts';

const FLAT = '\n[public]\nenabled = true\nhostname = "{name}-{agent}.example-pub.com"\n';
const NESTED = '\n[public]\nenabled = true\nhostname = "{name}.{agent}.pub.example-pub.com"\n';
const NONE = ONE.replace('mode = "tailscale"', 'mode = "none"');

type Rec = Record<string, unknown>;
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);

describe('[public] config', () => {
  test('off by default; on with a pattern; the zone found from [cloudflare] or the pattern', () => {
    expect(resolve().public).toEqual({ enabled: false, zone: '', hostname: '' });
    expect(resolve(BASE + FLAT).public).toEqual({
      enabled: true,
      zone: 'example-pub.com',
      hostname: '{name}-{agent}.example-pub.com',
    });
    const zoned = `${BASE}\n[cloudflare]\nzone = "example-pub.com"\n${NESTED}`;
    expect(resolve(zoned).public.zone).toBe('example-pub.com');
    expect(resolve(`${BASE}${NESTED}zone = "pub.example-pub.com"\n`).public.zone).toBe('pub.example-pub.com');
  });

  test('cluster.json carries it (the host and hub read it)', () => {
    const json = JSON.parse(config.toJson(resolve(BASE + FLAT))) as Rec;
    expect(json['public']).toEqual({
      enabled: true,
      zone: 'example-pub.com',
      hostname: '{name}-{agent}.example-pub.com',
    });
  });

  test('problems are named', () => {
    expect(problems(`${BASE}\n[public]\nenabled = true\n`)).toContain('[public] hostname is required');
    expect(problems(`${BASE}\n[public]\nenabled = "yes"\nhostname = "{name}-{agent}.example-pub.com"\n`)).toContain(
      '[public] enabled must be true or false',
    );
    expect(problems(`${BASE}\n[public]\nenabled = true\nhostname = "{agent}.example-pub.com"\n`)).toContain(
      'once each',
    );
    expect(problems(`${BASE}${FLAT}zone = "other.org"\n`)).toContain('must end in .other.org');
    expect(problems(`${BASE}${FLAT}color = "red"\n`)).toContain("[public] unknown key 'color'");
    expect(problems(`${BASE}${FLAT}zone = "not a zone"\n`)).toContain('[public] zone must be a domain');
  });

  test("a zone shared with the cluster's own names is refused (cookie scope); a separate one is fine", () => {
    const same = '\n[public]\nenabled = true\nhostname = "{name}-{agent}.example.com"\n'; // domain: agents.example.com
    expect(problems(BASE + same)).toContain('separate zone');
    expect(problems(BASE + '\n[public]\nenabled = true\nhostname = "{name}-{agent}.agents.example.com"\n')).toContain(
      'separate zone',
    );
    expect(
      problems(`${BASE}\n[cloudflare]\nzone = "example.com"\n${NESTED.replace('example-pub.com', 'example.com')}`),
    ).toContain('separate zone');
    expect(problems(BASE + FLAT)).not.toContain('separate zone');
    expect(problems(BASE + NESTED)).not.toContain('separate zone');
  });

  test('pair_domain, the tinyauth domain and the hub domain count as cluster names', () => {
    const pair = BASE.replace('pair_domain = ', 'x = ').replace(
      '[cluster]',
      '[cluster]\npair_domain = "{id}-t3.example-pub.com"',
    );
    expect(problems(pair + FLAT)).toContain('separate zone');
    expect(problems(BASE.replace('agents-hub.example.com', 'hub.example-pub.com') + FLAT)).toContain('separate zone');
  });

  test("ownNames covers every name publicHosts and privateNames return (apart from Bark's, checked at config time)", () => {
    const cfg = resolve(BASE + FLAT);
    const own = ownNames(cfg, cfg.bark.hostname);
    for (const name of [...render.publicHosts(cfg), ...render.privateNames(cfg)]) expect(own).toContain(name);
  });
});

describe('[public] rendering', () => {
  test('the strip list holds every header tinyauth and the gate set', () => {
    for (const h of [...render.TINYAUTH_HEADERS, ...render.CLIENT_HEADERS, 'Cookie']) expect(STRIPPED).toContain(h);
  });

  test('the edge gets a container-only `public` entrypoint; none when off', () => {
    const on = strings(render.edgeService(resolve(BASE + FLAT))['command']);
    expect(on).toContain('--entrypoints.public.address=:8091');
    expect(strings(render.edgeService(resolve(BASE + FLAT))['ports'])).toEqual(['127.0.0.1:8088:80']);
    expect(strings(render.edgeService(resolve())['command']).some((c) => c.includes('public.address'))).toBe(false);
  });

  test('cloudflared-public runs whenever [public] is on, in any auth mode, from its own token', () => {
    for (const text of [BASE, NONE, ONE]) {
      const services = render.core(resolve(text + FLAT)).services;
      const svc = services['cloudflared-public'] as Rec;
      expect(strings(svc['volumes'])).toEqual(['/srv/agentlab/secrets/cloudflared-public:/etc/cloudflared:ro']);
      expect(svc['extra_hosts']).toBeUndefined();
      expect(at(svc, 'networks', render.EDGE_NETWORK, 'aliases')).toEqual(['cloudflared-public']);
      expect(render.core(resolve(text)).services['cloudflared-public']).toBeUndefined();
    }
    // with auth "none" there is no other tunnel
    expect(render.core(resolve(NONE + FLAT)).services['cloudflared']).toBeUndefined();
  });

  test("no router of the cluster's own listens on the public entrypoint (none is without entryPoints)", () => {
    for (const text of [BASE, NONE, ONE]) {
      const routers = at(render.edge(resolve(text + FLAT)), 'http', 'routers') as Record<string, Rec>;
      for (const [name, r] of Object.entries(routers)) {
        expect([name, strings(r['entryPoints']).length > 0]).toEqual([name, true]);
        expect(strings(r['entryPoints'])).not.toContain('public');
      }
    }
  });

  test('allFiles: the routes file and the hub view, from the routes asked for', () => {
    const cfg = resolve(BASE + FLAT);
    const routes: PublicRoute[] = [
      { agent: 'sara', name: 't3', port: 3773, path: '/api/hooks/', at: 1, status: 'approved' },
      { agent: 'sara', name: 'app', port: 8080, path: '', at: 2, status: 'pending' }, // never served
    ];
    const files = render.allFiles(cfg, routes);
    const edgeText = files.get(PUBLIC_EDGE_FILE) ?? '';
    const doc = JSON.parse(edgeText.slice(edgeText.indexOf('\n') + 1)) as Rec;
    expect(at(doc, 'http', 'routers', 'public-sara_t3')).toEqual({
      entryPoints: ['public'],
      rule: `Host(\`t3-sara.example-pub.com\`) && (Path(\`/api/hooks\`) || PathPrefix(\`/api/hooks/\`)) && !PathRegexp(\`${TRAVERSAL}\`)`,
      service: 'public-sara_t3',
      middlewares: ['public-strip'],
    });
    expect(at(doc, 'http', 'services', 'public-sara_t3', 'loadBalancer', 'servers', 0, 'url')).toBe(
      'http://agent-sara:3773',
    );
    expect(JSON.parse(files.get(PUBLIC_VIEW) ?? '')).toEqual([
      {
        agent: 'sara',
        name: 't3',
        port: 3773,
        path: '/api/hooks/',
        url: 'https://t3-sara.example-pub.com/api/hooks/',
        at: 1,
        status: 'approved',
      },
      {
        agent: 'sara',
        name: 'app',
        port: 8080,
        path: '',
        url: 'https://app-sara.example-pub.com',
        at: 2,
        status: 'pending',
      },
    ]);
    expect(Object.keys(at(doc, 'http', 'routers') as Rec)).toEqual(['public-sara_t3']);
    // off: neither file is rendered
    const off = render.allFiles(resolve(), routes);
    expect(off.has(PUBLIC_EDGE_FILE)).toBe(false);
    expect(off.has(PUBLIC_VIEW)).toBe(false);
  });

  test('off: writeRendered writes neither file and removes the copies of when it was on', async () => {
    quiet();
    const [tmp, done] = tempDir();
    try {
      const data = (text: string): config.Cluster => resolve(text.replace('data = "/srv/agentlab"', `data = "${tmp}"`));
      const edge = `${tmp}/rendered/${PUBLIC_EDGE_FILE}`;
      const view = `${tmp}/rendered/${PUBLIC_VIEW}`;
      await render.writeRendered(data(BASE + FLAT), new Plan(false));
      expect([existsSync(edge), existsSync(view)]).toEqual([true, true]);
      const dry = await render.writeRendered(data(BASE), new Plan(true));
      expect(dry).toContain(PUBLIC_EDGE_FILE);
      expect(existsSync(edge)).toBe(true); // a dry run removes nothing
      const changed = await render.writeRendered(data(BASE), new Plan(false));
      expect(changed).toContain(PUBLIC_EDGE_FILE);
      expect(changed).toContain(PUBLIC_VIEW);
      expect([existsSync(edge), existsSync(view)]).toEqual([false, false]);
      const again = await render.writeRendered(data(BASE), new Plan(false));
      expect(again).not.toContain(PUBLIC_EDGE_FILE);
      expect(again).not.toContain(PUBLIC_VIEW);
    } finally {
      done();
    }
  });

  test('allFiles reads the routes from <data>/state', () => {
    const [tmp, done] = tempDir();
    try {
      mkdirSync(`${tmp}/state`);
      const route = { agent: 'omar', name: 'demo', port: 8080, path: '', at: 1, status: 'approved' };
      writeFileSync(`${tmp}/state/public-routes.json`, JSON.stringify({ routes: [route] }));
      const cfg = resolve((BASE + NESTED).replace('data = "/srv/agentlab"', `data = "${tmp}"`));
      expect(JSON.parse(render.allFiles(cfg).get(PUBLIC_VIEW) ?? '')).toEqual([
        { ...route, url: 'https://demo.omar.pub.example-pub.com' },
      ]);
    } finally {
      done();
    }
  });
});

describe('[public] Cloudflare setup on apply', () => {
  let tmp: string;
  let done: () => void;
  let fake: FakeCloudflare;

  beforeEach(() => {
    [tmp, done] = tempDir();
    mkdirSync(`${tmp}/secrets`);
    writeFileSync(`${tmp}/secrets/cf.token`, 'api-token');
    fake = new FakeCloudflare();
    spyOn(globalThis, 'fetch').mockImplementation(fake.fetch as typeof fetch);
    quiet();
  });

  afterEach(() => {
    mock.restore();
    Bun.spawnSync(['chmod', '-R', 'u+rwx', tmp]); // the token copy's folder is read-only (0500)
    done();
    quiet();
  });

  const cfgOf = (text: string): config.Cluster =>
    resolve(
      `${text.replace('data = "/srv/agentlab"', `data = "${tmp}"`)}\n[cloudflare]\naccount_id = "acc"\n` +
        `api_token_file = "${tmp}/secrets/cf.token"\n`,
    );

  test('auth "none": its own tunnel, wildcard ingress to the public entrypoint, wildcard DNS, the token', async () => {
    const cfg = cfgOf(NONE + FLAT);
    await cloudflare.syncPublic(cfg, new Plan(false));
    expect(fake.tunnels.map((t) => t['name'])).toEqual(['agentlab-test-public']);
    expect(fake.configs['t1']).toEqual({
      config: { ingress: [{ hostname: '*.example-pub.com', service: PUBLIC_EDGE }, { service: 'http_status:404' }] },
    });
    expect(fake.dns).toEqual([
      {
        type: 'CNAME',
        name: '*.example-pub.com',
        content: 't1.cfargotunnel.com',
        proxied: true,
        comment: 'agentlab-test-public',
        id: 'd0',
      },
    ]);
    expect(readFileSync(`${tmp}/${cloudflare.PUBLIC_TOKEN}`, 'utf8')).toBe('tunnel-token');
  });

  test('a second run changes nothing; a new pattern swaps the DNS records', async () => {
    await cloudflare.syncPublic(cfgOf(NONE + FLAT), new Plan(false));
    const writes = fake.calls.filter(([m]) => m !== 'GET').length;
    await cloudflare.syncPublic(cfgOf(NONE + FLAT), new Plan(false));
    expect(fake.calls.filter(([m]) => m !== 'GET').length).toBe(writes);
    await cloudflare.syncPublic(cfgOf(NONE + NESTED), new Plan(false));
    expect(fake.dns.map((r) => String(r['name'])).toSorted((x, y) => x.localeCompare(y))).toEqual([
      '*.omar.pub.example-pub.com',
      '*.sara.pub.example-pub.com',
    ]);
  });

  test("it never touches the cluster's own tunnel, and refuses someone else's DNS record", async () => {
    fake.tunnels.push({ id: 'main', name: 'agentlab-test' });
    fake.configs['main'] = { config: { ingress: [{ service: 'http_status:404' }], 'warp-routing': { enabled: true } } };
    const before = structuredClone(fake.configs['main']);
    await cloudflare.syncPublic(cfgOf(BASE + FLAT), new Plan(false));
    expect(fake.configs['main']).toEqual(before);
    fake.dns = [{ id: 'x', type: 'A', name: '*.example-pub.com', content: '1.2.3.4' }];
    const refused = await cloudflare.syncPublic(cfgOf(BASE + FLAT), new Plan(false)).then(
      () => null,
      (error: unknown) => error,
    );
    expect(String(refused)).toContain("*.example-pub.com record agentlab didn't create");
  });

  test('a dry run changes nothing; off or without a token, nothing is asked', async () => {
    await cloudflare.syncPublic(cfgOf(NONE + FLAT), new Plan(true));
    expect(fake.tunnels).toEqual([]);
    expect(fake.dns).toEqual([]);
    expect(OUT.changes.map((c) => c.change).join('\n')).toContain('create tunnel agentlab-test-public');
    fake.calls = [];
    await cloudflare.syncPublic(cfgOf(NONE), new Plan(false));
    const cfg = cfgOf(NONE + FLAT);
    cfg.cloudflare.api_token_file = `${tmp}/missing`;
    await cloudflare.syncPublic(cfg, new Plan(false));
    expect(fake.calls).toEqual([]);
    expect(OUT.warnings.join('\n')).toContain('no Cloudflare API token');
  });

  test('apply.publicTunnel warns instead of stopping when Cloudflare refuses', async () => {
    fake.dns = [{ id: 'x', type: 'A', name: '*.example-pub.com', content: '1.2.3.4' }];
    await apply.publicTunnel(cfgOf(NONE + FLAT), new Plan(true));
    expect(OUT.warnings.join('\n')).toContain('public URLs not set up');
  });
  const state = (): ReturnType<typeof readPublicReady> => readPublicReady(`${tmp}/state`);
  const tunnelsLeft = (): string[] => fake.tunnels.map((x) => String(x['name']));
  const stale = (id: string, name: string, content = 'old.cfargotunnel.com'): Record<string, unknown> => ({
    id,
    type: 'CNAME',
    name,
    content,
    proxied: true,
    comment: 'agentlab-test-public',
  });

  test('stale records are found on every page, not the first one only', async () => {
    fake.dns = Array.from({ length: 7 }, (_, i) => stale(`s${i}`, `*.old${i}.example-pub.com`));
    fake.dns.push({ id: 'mine', type: 'A', name: 'keep.example-pub.com', content: '1.2.3.4' });
    fake.pageCap = 2;
    await cloudflare.syncPublic(cfgOf(NONE + FLAT), new Plan(false));
    const pages = fake.calls.filter(([, p]) => p.includes('/dns_records?per_page'));
    expect(pages.length).toBeGreaterThan(3); // ceil(9 / 2) pages of the stale listing
    expect(fake.dns.map((r) => String(r['name'])).toSorted()).toEqual(['*.example-pub.com', 'keep.example-pub.com']);
  });

  test('an exact record that matches the pattern is named in a warning (and left alone)', async () => {
    fake.dns = [{ id: 'dock', type: 'CNAME', name: 't3-sara.example-pub.com', content: 'other.cfargotunnel.com' }];
    await cloudflare.syncPublic(cfgOf(NONE + FLAT), new Plan(false));
    const said = OUT.warnings.join('\n');
    expect(said).toContain('t3-sara.example-pub.com');
    expect(said).toContain('DockFlare');
    expect(fake.dns.some((r) => r['id'] === 'dock')).toBe(true);
    // a record that doesn't match the pattern, and agentlab's own wildcard, are not named
    quiet();
    fake.dns = [{ id: 'www', type: 'A', name: 'www.other.example-pub.com', content: '1.2.3.4' }];
    await cloudflare.syncPublic(cfgOf(NONE + FLAT), new Plan(false));
    expect(OUT.warnings.join('\n')).not.toContain('DockFlare');
  });

  test('the ready marker: ok only once everything worked; not ok with the reason', async () => {
    spyOn(util, 'chown').mockImplementation(() => undefined);
    fake.dns = [{ id: 'x', type: 'A', name: '*.example-pub.com', content: '1.2.3.4' }];
    await apply.publicTunnel(cfgOf(NONE + FLAT), new Plan(false));
    expect(state()).toMatchObject({ ok: false, hostname: '{name}-{agent}.example-pub.com' });
    expect(state()?.why).toContain("*.example-pub.com record agentlab didn't create");
    fake.dns = [];
    await apply.publicTunnel(cfgOf(NONE + FLAT), new Plan(false));
    expect(state()).toMatchObject({ ok: true, why: '' });
    expect(readFileSync(`${tmp}/secrets/cloudflared-public/token`, 'utf8')).toBe('tunnel-token');
    // nothing changed: the marker is not rewritten
    const at = state()?.at;
    await apply.publicTunnel(cfgOf(NONE + FLAT), new Plan(false));
    expect(state()?.at).toBe(at);
    // a dry run writes none
    rmMarker();
    await apply.publicTunnel(cfgOf(NONE + FLAT), new Plan(true));
    expect(state()).toBeNull();
  });

  const rmMarker = (): void => {
    rmSync(`${tmp}/state/${PUBLIC_READY}`, { force: true });
  };

  test('no token: not live, with the reason', async () => {
    const cfg = cfgOf(NONE + FLAT);
    cfg.cloudflare.api_token_file = `${tmp}/missing`;
    await apply.publicTunnel(cfg, new Plan(false));
    expect(state()?.ok).toBe(false);
    expect(state()?.why).toContain('no Cloudflare API token');
  });

  test('a network error or a 5xx is a warning and ok=false, not a failed apply', async () => {
    fake.failFetch = () => new TypeError('fetch failed');
    await apply.publicTunnel(cfgOf(NONE + FLAT), new Plan(false));
    expect(OUT.warnings.join('\n')).toContain('public URLs not set up');
    expect(OUT.warnings.join('\n')).toContain('tries again');
    expect(state()).toMatchObject({ ok: false });
    expect(state()?.why).toContain('no answer');
    fake.failFetch = null;
    quiet();
    fake.failStatus = 502;
    await apply.publicTunnel(cfgOf(NONE + FLAT), new Plan(false));
    expect(OUT.warnings.join('\n')).toContain('tries again');
    expect(state()?.why).toContain('HTTP 502');
  });

  test('turned off: DNS then the tunnel (connections first), then the token files and the marker; again is a no-op', async () => {
    spyOn(util, 'chown').mockImplementation(() => undefined);
    fake.tunnels.push({ id: 'main', name: 'agentlab-test' });
    fake.dns = [
      { id: 'theirs', type: 'CNAME', name: '*.else.example-pub.com', content: 'o.cfargotunnel.com', comment: 'x' },
    ];
    await apply.publicTunnel(cfgOf(NONE + FLAT), new Plan(false));
    expect(tunnelsLeft()).toEqual(['agentlab-test', 'agentlab-test-public']);
    expect(existsSync(`${tmp}/${cloudflare.PUBLIC_TOKEN}`)).toBe(true);
    fake.writes = [];
    await apply.publicTunnel(cfgOf(NONE), new Plan(true)); // a dry run changes nothing
    expect(fake.writes).toEqual([]);
    expect(existsSync(`${tmp}/state/${PUBLIC_READY}`)).toBe(true);
    await apply.publicTunnel(cfgOf(NONE), new Plan(false));
    expect(fake.writes).toEqual([
      ['DELETE', '/zones/z1/dns_records/d1'],
      ['DELETE', '/accounts/acc/cfd_tunnel/t2/connections'],
      ['DELETE', '/accounts/acc/cfd_tunnel/t2'],
    ]);
    // the cluster's own tunnel and other people's records stay
    expect(tunnelsLeft()).toEqual(['agentlab-test']);
    expect(fake.dns.map((r) => r['id'])).toEqual(['theirs']);
    for (const gone of [cloudflare.PUBLIC_TOKEN, 'secrets/cloudflared-public', `state/${PUBLIC_READY}`]) {
      expect(existsSync(`${tmp}/${gone}`)).toBe(false);
    }
    // idempotent: no traces left, so no call at all
    fake.calls = [];
    await apply.publicTunnel(cfgOf(NONE), new Plan(false));
    expect(fake.calls).toEqual([]);
  });

  test('turned off with only part of it left: the rest is removed (tunnel gone already, records still there)', async () => {
    fake.dns = [stale('a', '*.example-pub.com', 'gone.cfargotunnel.com')];
    mkdirSync(`${tmp}/state`);
    writeFileSync(`${tmp}/state/${PUBLIC_READY}`, '{}');
    await apply.publicTunnel(cfgOf(NONE), new Plan(false));
    expect(fake.dns).toEqual([]);
    expect(existsSync(`${tmp}/state/${PUBLIC_READY}`)).toBe(false);
  });

  test('turned off but Cloudflare cannot be reached: a warning, and the traces stay for the next apply', async () => {
    await apply.publicTunnel(cfgOf(NONE + FLAT), new Plan(false)).catch(() => undefined);
    fake.failFetch = () => new TypeError('fetch failed');
    quiet();
    await apply.publicTunnel(cfgOf(NONE), new Plan(false));
    expect(OUT.warnings.join('\n')).toContain('not removed');
    expect(existsSync(`${tmp}/state/${PUBLIC_READY}`)).toBe(true);
    fake.failFetch = null;
    await apply.publicTunnel(cfgOf(NONE), new Plan(false));
    expect(fake.tunnels).toEqual([]);
    expect(existsSync(`${tmp}/state/${PUBLIC_READY}`)).toBe(false);
  });

  test("a new pattern removes the old pattern's wildcard records only (agentlab's own)", async () => {
    fake.dns = [
      { id: 'theirs', type: 'CNAME', name: '*.old.example-pub.com', content: 'o.cfargotunnel.com', comment: 'x' },
    ];
    await cloudflare.syncPublic(cfgOf(NONE + FLAT), new Plan(false));
    await cloudflare.syncPublic(cfgOf(NONE + NESTED), new Plan(false));
    expect(fake.dns.map((r) => String(r['name'])).toSorted()).toEqual([
      '*.old.example-pub.com',
      '*.omar.pub.example-pub.com',
      '*.sara.pub.example-pub.com',
    ]);
  });
});
