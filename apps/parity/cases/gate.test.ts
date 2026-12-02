// The gate's decisions, pages and sign-in, asked of the Python and the TS build with the same cluster.json, secrets
// folder, Cloudflare keys and agents' onboarding answers (one fake for both, reached by rewriting the URLs each build
// fetches). Cookies one build mints are also handed to the other: a browser signed in before the switch stays signed in.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import type { ClusterJson } from '@agentlab/cluster';
import { exampleCluster } from '@agentlab/cluster/testing';
import { check, keyBytes } from '@agentlab/scope';
import expected from '../expected-diffs/gate.ts';
import {
  both,
  describeParity,
  freePort,
  parity,
  put,
  pythonGate,
  reduce,
  signedIn,
  tsService,
  workdir,
  writeCluster,
  writeSessionKey,
  type Exchange,
  type RequestSpec,
  type Service,
} from '../src/index.ts';

const DOMAIN = 'agents.example.com';
const HUB = 'agents-hub.example.com';
const COOLIFY = 'agents-coolify.example.com';
const TEAM = 'example';
const AUD = 'aud';
const ACCESS = `https://${TEAM}.cloudflareaccess.com`;
const CLIENT = 'cid-123';
const ISSUER = `${ACCESS}/cdn-cgi/access/sso/oidc/${CLIENT}`;
const SESSION = '__Host-agentlab_session';
const PENDING = '__Host-agentlab_oidc';
const DONE = new Set(['sara', 'adam']); // onboarding finished; sara-side's isn't

interface TestKey {
  priv: KeyObject;
  jwk: Record<string, unknown>;
}

function newKey(kid: string): TestKey {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return { priv: privateKey, jwk: { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' } };
}

const KEY = newKey('k1');
const STRANGER = newKey('k1'); // the same kid, another key

function b64(data: string | Uint8Array): string {
  return Buffer.from(data).toString('base64url');
}

function jwt(claims: Record<string, unknown>, key = KEY.priv, alg = 'RS256'): string {
  const head = b64(JSON.stringify({ alg, typ: 'JWT', kid: 'k1' }));
  const body = b64(JSON.stringify(Object.fromEntries(Object.entries(claims).filter(([, v]) => v !== undefined))));
  if (alg === 'none') return `${head}.${body}.`;
  return `${head}.${body}.${b64(sign('sha256', Buffer.from(`${head}.${body}`), key))}`;
}

// A Cloudflare Access token for this application; `email` undefined leaves the claim out (a service token).
function access(email: string | undefined, over: Record<string, unknown> = {}, key = KEY.priv): string {
  const now = Math.trunc(Date.now() / 1000);
  return jwt({ email, aud: [AUD], iss: ACCESS, iat: now, nbf: now, exp: now + 600, sub: 'x', ...over }, key);
}

// The Access application and the agents' Accounts apps, as one fake both builds reach.
interface TokenCall {
  form: Record<string, string>;
  basic: boolean;
}

function startFake(): { port: number; tokenCalls: TokenCall[]; stop: () => void } {
  const tokenCalls: TokenCall[] = [];
  const keys = { keys: [KEY.jwk] };
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === '/cdn-cgi/access/certs') return Response.json(keys);
      const sso = '/cdn-cgi/access/sso/oidc/cid-123';
      if (path === `${sso}/.well-known/openid-configuration`) {
        return Response.json({
          issuer: ISSUER,
          authorization_endpoint: `${ISSUER}/authorization`,
          token_endpoint: `${ISSUER}/token`,
          jwks_uri: `${ISSUER}/jwks`,
        });
      }
      if (path === `${sso}/jwks`) return Response.json(keys);
      if (path === `${sso}/token` && req.method === 'POST') {
        const form = Object.fromEntries(new URLSearchParams(await req.text()));
        tokenCalls.push({ form, basic: (req.headers.get('authorization') ?? '').startsWith('Basic ') });
        const asked = JSON.parse(Buffer.from(form['code'] ?? '', 'base64url').toString()) as Record<string, string>;
        const now = Math.trunc(Date.now() / 1000);
        const claims = {
          iss: ISSUER,
          aud: CLIENT,
          iat: now,
          exp: now + 300,
          nonce: asked['nonce'],
          email: asked['email'],
        };
        return Response.json({ id_token: jwt(claims), token_type: 'Bearer' });
      }
      const onboarding = /^\/agent\/([a-z0-9-]+)\/api\/onboarding$/.exec(path);
      if (onboarding?.[1]) {
        const done = DONE.has(onboarding[1]);
        return Response.json({ done, ready: done, steps: [{ id: 'claude', done, optional: false }] });
      }
      return new Response('not here', { status: 404 });
    },
  });
  return { port: server.port ?? 0, tokenCalls, stop: () => void server.stop(true) };
}

// Where each build's fetches of Cloudflare and of agents go instead: [pattern, Python replacement, JS replacement].
function moves(fake: number): [string, string, string][] {
  const base = `http://127.0.0.1:${fake}`;
  return [
    ['^https://example\\.cloudflareaccess\\.com', base, base],
    ['^http://agent-([a-z0-9-]+):8790', `${base}/agent/\\1`, `${base}/agent/$1`],
  ];
}

function pythonMoves(rules: [string, string, string][]): string {
  return [
    'import json, re, urllib.request',
    `_rules = [(re.compile(p), r) for p, r, _ in json.loads(${JSON.stringify(JSON.stringify(rules))})]`,
    '_urlopen = urllib.request.urlopen',
    'def _moved(url):',
    '    for p, r in _rules:',
    '        url = p.sub(r, url, count=1)',
    '    return url',
    'def _open(req, *args, **kwargs):',
    '    if isinstance(req, str):',
    '        req = _moved(req)',
    '    else:',
    '        req.full_url = _moved(req.full_url)',
    '    return _urlopen(req, *args, **kwargs)',
    'urllib.request.urlopen = _open',
  ].join('\n');
}

// Preloaded into the TS gate: the same rewrite of every fetch.
const TS_MOVES = `const rules = JSON.parse(process.env.PARITY_MOVES).map(([p, , r]) => [new RegExp(p), r]);
const real = globalThis.fetch;
const moved = (url) => rules.reduce((u, [p, r]) => u.replace(p, r), url);
globalThis.fetch = Object.assign(
  (input, init) => input instanceof Request ? real(new Request(moved(input.url), input), init) : real(moved(String(input)), init),
  real,
);
`;

interface Gates {
  targets: { python: string; ts: string };
  stop: () => Promise<void>;
}

async function startGates(dir: string, cluster: ClusterJson, fake: number, secrets?: string): Promise<Gates> {
  const config = writeCluster(dir, cluster);
  const rules = moves(fake);
  const preload = put(join(dir, 'moves.js'), TS_MOVES);
  const allowNone = cluster.auth.mode === 'none';
  const [py, ts] = [await freePort(), await freePort()];
  const started = await Promise.allSettled([
    pythonGate({ port: py, config, allowNone, prelude: pythonMoves(rules), ...(secrets ? { secrets } : {}) }),
    tsService('gate', {
      entry: 'apps/gate/src/main.ts',
      port: ts,
      env: {
        GATE_CONFIG: config,
        GATE_PORT: String(ts),
        ...(secrets ? { GATE_SECRETS: secrets } : {}),
        ...(allowNone ? { GATE_ALLOW_NONE: '1' } : {}),
        BUN_OPTIONS: `--preload ${preload}`,
        PARITY_MOVES: JSON.stringify(rules),
      },
    }),
  ]);
  const services = started.flatMap((s) => (s.status === 'fulfilled' ? [s.value] : []));
  const stop = async (): Promise<void> => {
    await Promise.all(services.map((s: Service) => s.stop()));
  };
  const failed = started.find((s) => s.status === 'rejected');
  if (failed) {
    await stop();
    throw failed.reason;
  }
  return { targets: { python: `http://127.0.0.1:${py}`, ts: `http://127.0.0.1:${ts}` }, stop };
}

function cluster(over: Partial<ClusterJson> = {}, auth: Partial<ClusterJson['auth']> = {}): ClusterJson {
  const base = exampleCluster();
  return {
    ...base,
    domain: DOMAIN,
    hub_domain: HUB,
    coolify_domain: COOLIFY,
    ...over,
    auth: {
      ...base.auth,
      admins: ['Admin@example.com'],
      cloudflare: { ...base.auth.cloudflare, team: TEAM, audience: AUD, https: true },
      ...auth,
    },
  };
}

interface Forwarded {
  host?: string;
  uri?: string;
  proto?: string;
  method?: string;
  page?: boolean; // a browser navigation (Sec-Fetch-Mode: navigate)
  token?: string;
  cookie?: string;
  site?: string;
  port?: string;
  extra?: Record<string, string>;
}

// A forwardAuth request as Traefik sends it for the original request these fields describe.
function verify(f: Forwarded = {}, method = 'GET'): RequestSpec {
  const headers: Record<string, string> = {
    'x-forwarded-host': f.host ?? DOMAIN,
    'x-forwarded-uri': f.uri ?? '/app',
    'x-forwarded-proto': f.proto ?? 'http',
    'x-forwarded-method': f.method ?? 'GET',
    ...(f.page ? { 'sec-fetch-mode': 'navigate', accept: 'text/html' } : {}),
    ...(f.token ? { 'cf-access-jwt-assertion': f.token } : {}),
    ...(f.cookie ? { cookie: f.cookie } : {}),
    ...(f.site ? { 'x-agentlab-site': f.site } : {}),
    ...(f.port ? { 'x-forwarded-port': f.port } : {}),
    ...f.extra,
  };
  return { method, path: '/verify', headers };
}

// The proof carries its expiry second, so each side's is checked against what it vouches for instead of compared.
function settle(ex: Exchange, key: string): Exchange {
  const proof = ex.headers['x-agentlab-proof'];
  if (proof === undefined) return ex;
  const h = ex.headers;
  const ok = check(
    keyBytes(key),
    proof,
    h['x-agentlab-user'] ?? '',
    h['x-agentlab-admin'] ?? '',
    h['x-agentlab-agent'] ?? '',
  );
  return { ...ex, headers: { ...h, 'x-agentlab-proof': ok ? '<valid>' : `<invalid ${proof}>` } };
}

// The authorization URL with its per-sign-in random values blanked.
function blankRandom(ex: Exchange): Exchange {
  const location = ex.headers['location'];
  if (!location?.startsWith(ACCESS)) return ex;
  const url = new URL(location);
  for (const k of ['state', 'nonce', 'code_challenge'])
    if (url.searchParams.has(k)) url.searchParams.set(k, '<random>');
  return { ...ex, headers: { ...ex.headers, location: url.toString() } };
}

function cookieValue(res: Response, name: string): string {
  for (const line of res.headers.getSetCookie()) {
    const pair = line.split(';')[0] ?? '';
    if (pair.startsWith(`${name}=`)) return pair.slice(name.length + 1);
  }
  return '';
}

async function send(target: string, req: RequestSpec): Promise<Response> {
  return fetch(target + req.path, {
    method: req.method ?? 'GET',
    headers: req.headers ?? {},
    redirect: 'manual',
    signal: AbortSignal.timeout(30_000),
  });
}

describeParity('gate', () => {
  const p = parity('gate', expected);
  const w = workdir('parity-gate-');
  let fake: ReturnType<typeof startFake>;
  let key = '';
  let secrets = '';

  beforeAll(() => {
    fake = startFake();
    secrets = join(w.dir, 'secrets');
    key = writeSessionKey(secrets);
    put(join(secrets, 'oidc-client-id'), `${CLIENT}\n`, 0o600);
    put(join(secrets, 'oidc-client-secret'), 's3cret:/x\n', 0o600);
  });
  afterAll(() => {
    fake.stop();
    w.remove();
    p.finish();
  });

  // Both builds asked the same; their answers must match, and `status` says what that answer is.
  async function same(gates: Gates, label: string, req: RequestSpec, status: number): Promise<Exchange> {
    const r = await both(gates.targets, req);
    const python = blankRandom(settle(r.python, key));
    const ts = blankRandom(settle(r.ts, key));
    p.same(label, python, ts);
    expect(ts.status).toBe(status);
    return ts;
  }

  describe('cloudflare-access', () => {
    let g: Gates;
    beforeAll(async () => {
      g = await startGates(join(w.dir, 'cloudflare'), cluster(), fake.port, secrets);
    }, 60_000);
    afterAll(async () => {
      await g.stop();
    });

    test('the owner of one agent gets it, with a proof', async () => {
      const ex = await same(g, 'own agent', verify({ token: access('adam@example.com') }), 200);
      expect(ex.headers['x-agentlab-agent']).toBe('adam');
      expect(ex.headers['x-agentlab-proof']).toBe('<valid>');
    });

    test('two agents and no choice: the picker; a choice: that agent, onboarding first', async () => {
      await same(g, 'two agents', verify({ token: access('sara@example.com') }), 200);
      await same(g, 'chosen', verify({ token: access('sara@example.com'), cookie: 'agentlab_view=sara' }), 200);
      const pending = verify({ token: access('sara@example.com'), cookie: 'agentlab_view=sara-side' });
      await same(g, 'onboarding', pending, 302);
      const tools = verify({
        token: access('sara@example.com'),
        cookie: 'agentlab_view=sara-side',
        uri: '/_agentlab/',
      });
      await same(g, 'onboarding not on /_agentlab', tools, 200);
    });

    test("view cookies: an admin's opens anything, nobody else's opens someone else's", async () => {
      await same(
        g,
        'admin view',
        verify({ token: access('ADMIN@example.com'), cookie: 'agentlab_view=sara-side' }),
        200,
      );
      await same(g, 'foreign view', verify({ token: access('adam@example.com'), cookie: 'agentlab_view=sara' }), 200);
      await same(g, 'nobody', verify({ token: access('nobody@example.com') }), 200);
    });

    test('hub, Coolify and unknown hosts', async () => {
      await same(g, 'hub owner', verify({ host: HUB, token: access('sara@example.com') }), 200);
      await same(g, 'hub no agent', verify({ host: HUB, token: access('nobody@example.com') }), 403);
      await same(g, 'hub admin', verify({ host: HUB, token: access('admin@example.com') }), 200);
      await same(g, 'coolify owner', verify({ host: COOLIFY, token: access('sara@example.com') }), 403);
      await same(g, 'coolify admin', verify({ host: COOLIFY, token: access('admin@example.com') }), 200);
      const unknown = verify({ host: 'evil.example.com', token: access('admin@example.com'), page: true });
      await same(g, 'unknown host', unknown, 403);
      await same(g, 'mixed case', verify({ host: 'Agents.Example.COM:443', token: access('adam@example.com') }), 200);
    });

    test('X-Agentlab-Site decides over the host, which must still be ours', async () => {
      await same(g, 'site hub', verify({ site: 'hub', token: access('sara@example.com') }), 200);
      await same(g, 'site bogus', verify({ site: 'bogus', token: access('sara@example.com') }), 403);
      await same(g, 'site empty', verify({ site: ' ', token: access('sara@example.com') }), 403);
      await same(g, 'site coolify', verify({ site: 'coolify', host: HUB, token: access('admin@example.com') }), 200);
      const foreign = verify({ site: 'agent', host: 'evil.example.com', token: access('sara@example.com') });
      await same(g, 'site foreign host', foreign, 403);
    });

    test('bad tokens are refused', async () => {
      const now = Math.trunc(Date.now() / 1000);
      const bad: [string, string][] = [
        ['wrong audience', access('adam@example.com', { aud: ['other'] })],
        ['wrong issuer', access('adam@example.com', { iss: 'https://evil.cloudflareaccess.com' })],
        ['expired', access('adam@example.com', { exp: now - 3600, iat: now - 7200, nbf: now - 7200 })],
        ['no exp', access('adam@example.com', { exp: undefined })],
        [
          'alg none',
          jwt({ email: 'adam@example.com', aud: [AUD], iss: ACCESS, iat: now, exp: now + 600 }, KEY.priv, 'none'),
        ],
        ['another key', access('adam@example.com', {}, STRANGER.priv)],
        ['no email', access(undefined)],
        ['garbage', 'not.a.token'],
      ];
      for (const [label, token] of bad) await same(g, label, verify({ token }), 403);
      await same(g, 'no token', verify(), 403);
      await same(g, 'no token, a page', verify({ page: true }), 403);
    });

    test("Cloudflare's email header must match the token on the main domain only", async () => {
      const said = { 'cf-access-authenticated-user-email': 'sara@example.com' };
      await same(g, 'email mismatch', verify({ token: access('adam@example.com'), extra: said }), 403);
      await same(
        g,
        'email mismatch on the hub',
        verify({ host: HUB, token: access('adam@example.com'), extra: said }),
        200,
      );
      const match = { 'cf-access-authenticated-user-email': 'ADAM@example.com' };
      await same(g, 'email match', verify({ token: access('adam@example.com'), extra: match }), 200);
    });

    test("the CF_Authorization cookie stands in for the header; other modes' headers mean nothing", async () => {
      await same(g, 'cf cookie', verify({ cookie: `CF_Authorization=${access('adam@example.com')}` }), 200);
      const others = { 'tailscale-user-login': 'adam@example.com', 'remote-email': 'adam@example.com' };
      await same(g, 'other headers', verify({ extra: others }), 403);
    });

    test('/verify answers any method', async () => {
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD']) {
        await same(g, `verify ${method}`, verify({ token: access('adam@example.com'), method }, method), 200);
      }
    });

    test("the main domain's front door is the hub; /?t3 opens T3 for the session", async () => {
      await same(g, 'front door', verify({ uri: '/', page: true, token: access('adam@example.com') }), 302);
      await same(g, 'front door t3', verify({ uri: '/?t3', page: true, token: access('adam@example.com') }), 302);
      const marked = verify({ uri: '/', page: true, cookie: 'agentlab_t3=1', token: access('adam@example.com') });
      await same(g, 'front door marked', marked, 200);
      await same(g, 'front door script', verify({ uri: '/', token: access('adam@example.com') }), 200);
      const post = verify({ uri: '/', page: true, method: 'POST', token: access('adam@example.com') });
      await same(g, 'front door post', post, 200);
    });

    test('plain HTTP is sent to HTTPS once https-live is there', async () => {
      const live = put(join(secrets, 'https-live'), '');
      try {
        await same(g, 'https live', verify({ uri: '/x?y=1', token: access('adam@example.com') }), 308);
        await same(g, 'https live, unsafe uri', verify({ uri: '//evil.com', token: access('adam@example.com') }), 308);
      } finally {
        rmSync(live);
      }
    });

    test('pages: the picker, switching agents, and only with pass 1 headers on the main domain', async () => {
      const page = (path: string, who: Parameters<typeof signedIn>[1], host = DOMAIN): RequestSpec => ({
        path,
        headers: { host, accept: 'text/html', ...signedIn(key, who) },
      });
      await same(g, 'menu', page('/_agentlab/', { user: 'sara@example.com', agent: 'sara' }), 200);
      await same(g, 'menu pending', page('/_agentlab/', { user: 'sara@example.com', agent: 'sara-side' }), 200);
      await same(g, 'menu picker', page('/_agentlab/', { user: 'sara@example.com', agent: 'gate' }), 200);
      await same(g, 'menu admin', page('/_agentlab/', { user: 'admin@example.com', admin: true, agent: 'adam' }), 200);
      await same(g, 'menu nobody', page('/anything', { user: 'nobody@example.com', agent: 'gate' }), 200);
      const view = page('/_agentlab/view/adam?next=/files/', { user: 'admin@example.com', admin: true, agent: 'gate' });
      await same(g, 'view admin', view, 303);
      await same(g, 'view chats', page('/_agentlab/view/sara-side', { user: 'sara@example.com', agent: 'sara' }), 303);
      await same(g, 'view refused', page('/_agentlab/view/adam', { user: 'sara@example.com', agent: 'sara' }), 403);
      await same(g, 'view missing', page('/_agentlab/view/ghost', { user: 'admin@example.com', admin: true }), 403);
      await same(g, 'view me', page('/_agentlab/view/me?next=/x', { user: 'sara@example.com', agent: 'sara' }), 303);
      for (const next of ['//evil.com', '/\\evil.com', 'https://evil.com', '/%0d%0aSet-Cookie:x']) {
        const q = new URLSearchParams({ next }).toString();
        await same(g, `next ${next}`, page(`/_agentlab/view/me?${q}`, { user: 'sara@example.com' }), 303);
      }
      await same(g, 'pages on the hub', page('/_agentlab/', { user: 'sara@example.com' }, HUB), 403);
      await same(g, 'pages without pass 1', { path: '/_agentlab/', headers: { host: DOMAIN } }, 403);
      await same(g, 'pages by POST', { ...page('/_agentlab/', { user: 'sara@example.com' }), method: 'POST' }, 405);
      await same(g, 'health', { path: '/health' }, 200);
      await same(g, 'health HEAD', { method: 'HEAD', path: '/health' }, 200);
      const bad = page('/_agentlab/%zz', { user: 'sara@example.com', agent: 'sara' });
      await same(g, 'a page path with bad percent-encoding', bad, 200);
    });

    test('a big Cookie jar still fits', async () => {
      const jar = `junk=${'x'.repeat(40_000)}; CF_Authorization=${access('adam@example.com')}`;
      await same(g, 'big cookie jar', verify({ cookie: jar }), 200);
    });

    describe('the HTTPS sign-in', () => {
      const https = (f: Forwarded = {}): RequestSpec => verify({ proto: 'https', ...f });

      // A sign-in on one build to its end: the authorization redirect, Access's answer, the callback.
      async function signIn(target: string, email: string): Promise<{ start: Response; done: Response }> {
        const start = await send(target, https({ uri: '/somewhere?x=1', page: true }));
        const authorize = new URL(start.headers.get('location') ?? '');
        const code = b64(JSON.stringify({ nonce: authorize.searchParams.get('nonce'), email }));
        const query = new URLSearchParams({ state: authorize.searchParams.get('state') ?? '', code });
        const cookie = `${PENDING}=${cookieValue(start, PENDING)}`;
        const done = await send(target, https({ uri: `/_agentlab/oidc/callback?${query.toString()}`, cookie }));
        return { start, done };
      }

      test('scripts get 401, a page is sent to sign in', async () => {
        await same(g, 'https script', https(), 401);
        await same(g, 'https page', https({ uri: '/somewhere?x=1', page: true }), 302);
      });

      test('a full sign-in ends the same way, and the session cookie of each build lets the other in', async () => {
        fake.tokenCalls.length = 0;
        const py = await signIn(g.targets.python, 'Adam@Example.com');
        const ts = await signIn(g.targets.ts, 'Adam@Example.com');
        const pySession = cookieValue(py.done, SESSION);
        const tsSession = cookieValue(ts.done, SESSION);
        p.same('sign-in start', blankRandom(await reduce(py.start)), blankRandom(await reduce(ts.start)));
        const tsDone = await reduce(ts.done);
        p.same('sign-in callback', await reduce(py.done), tsDone);
        expect(tsDone.status).toBe(302);
        expect(tsDone.headers['location']).toBe(`https://${DOMAIN}/somewhere?x=1`);
        // the token request: the same form (but its one-time values) and the same client authentication
        const calls = fake.tokenCalls.map((c) => ({ ...c, form: { ...c.form, code: '<code>', code_verifier: '<v>' } }));
        expect(calls).toHaveLength(2);
        p.same('token request', calls[0], calls[1]);
        // after the switch: Python's session in the TS gate, and the other way round
        const crossTs = await reduce(await send(g.targets.ts, https({ cookie: `${SESSION}=${pySession}` })));
        const crossPy = await reduce(await send(g.targets.python, https({ cookie: `${SESSION}=${tsSession}` })));
        p.same('session across builds', settle(crossPy, key), settle(crossTs, key));
        expect(crossTs.status).toBe(200);
        expect(crossTs.headers['x-agentlab-user']).toBe('adam@example.com');
      });

      test('a sign-in Python started finishes on the TS gate', async () => {
        const start = await send(g.targets.python, https({ uri: '/after?switch=1', page: true }));
        const authorize = new URL(start.headers.get('location') ?? '');
        const code = b64(JSON.stringify({ nonce: authorize.searchParams.get('nonce'), email: 'sara@example.com' }));
        const query = new URLSearchParams({ state: authorize.searchParams.get('state') ?? '', code });
        const cookie = `${PENDING}=${cookieValue(start, PENDING)}`;
        const done = await reduce(
          await send(g.targets.ts, https({ uri: `/_agentlab/oidc/callback?${query.toString()}`, cookie })),
        );
        expect(done.status).toBe(302);
        expect(done.headers['location']).toBe(`https://${DOMAIN}/after?switch=1`);
      });

      test('a wrong state, a forged session and logout', async () => {
        const start = await send(g.targets.python, https({ page: true }));
        const pending = `${PENDING}=${cookieValue(start, PENDING)}`;
        const wrong = https({ uri: '/_agentlab/oidc/callback?state=nope&code=x', cookie: pending });
        await same(g, 'wrong state', wrong, 403);
        await same(g, 'no pending', https({ uri: '/_agentlab/oidc/callback?state=a&code=b' }), 403);
        await same(g, 'forged session', https({ cookie: `${SESSION}=gAAAAABforged` }), 401);
        await same(g, 'logout', https({ uri: '/_agentlab/oidc/logout' }), 302);
      });
    });
  });

  describe('right after a start', () => {
    let g: Gates;
    beforeAll(async () => {
      g = await startGates(
        join(w.dir, 'fresh'),
        cluster({}, { cloudflare: { ...cluster().auth.cloudflare, https: false } }),
        fake.port,
      );
    }, 60_000);
    afterAll(async () => {
      await g.stop();
    });

    test("a page's parallel first requests all get in while the Access keys are fetched", async () => {
      const req = verify({ token: access('adam@example.com') });
      for (const [side, target] of Object.entries(g.targets)) {
        const statuses = await Promise.all(Array.from({ length: 8 }, () => send(target, req).then((r) => r.status)));
        expect([side, statuses]).toEqual([side, Array.from({ length: 8 }, () => 200)]);
      }
    });
  });

  describe('tailscale', () => {
    let g: Gates;
    beforeAll(async () => {
      const config = cluster({ hub_domain: '', coolify_domain: '' }, { mode: 'tailscale' });
      g = await startGates(join(w.dir, 'tailscale'), config, fake.port, secrets);
    }, 60_000);
    afterAll(async () => {
      await g.stop();
    });

    test('the login header is the identity, and required', async () => {
      const login = { 'tailscale-user-login': 'Adam@example.com' };
      await same(g, 'ts login', verify({ extra: login }), 200);
      await same(g, 'ts no login', verify(), 403);
      await same(g, 'ts access token', verify({ token: access('adam@example.com') }), 403);
      await same(g, 'ts hub port', verify({ port: '8443', extra: login }), 200);
      await same(g, 'ts hub port in host', verify({ host: `${DOMAIN}:8443`, extra: login }), 200);
      await same(g, 'ts site', verify({ site: 'hub', extra: { 'tailscale-user-login': 'nobody@example.com' } }), 403);
      const onboarding = verify({
        cookie: 'agentlab_view=sara-side',
        extra: { 'tailscale-user-login': 'sara@example.com' },
      });
      await same(g, 'ts onboarding link', onboarding, 302);
      await same(g, 'ts front door', verify({ uri: '/', page: true, extra: login }), 302);
    });
  });

  describe('tinyauth', () => {
    let g: Gates;
    beforeAll(async () => {
      g = await startGates(join(w.dir, 'tinyauth'), cluster({}, { mode: 'tinyauth' }), fake.port, secrets);
    }, 60_000);
    afterAll(async () => {
      await g.stop();
    });

    test('Remote-Email is the identity, and required', async () => {
      await same(g, 'tinyauth email', verify({ extra: { 'remote-email': 'adam@example.com' } }), 200);
      await same(g, 'tinyauth none', verify(), 403);
      await same(g, 'tinyauth not an email', verify({ extra: { 'remote-email': 'adam' } }), 403);
    });
  });

  describe('mode none', () => {
    let g: Gates;
    beforeAll(async () => {
      g = await startGates(join(w.dir, 'none'), cluster({}, { mode: 'none' }), fake.port);
    }, 60_000);
    afterAll(async () => {
      await g.stop();
    });

    test('everyone is local@localhost, an admin, and no proof is signed without a key', async () => {
      const ex = await same(g, 'none', verify(), 200);
      expect(ex.headers['x-agentlab-user']).toBe('local@localhost');
      expect(ex.headers['x-agentlab-proof']).toBeUndefined();
      await same(g, 'none coolify', verify({ host: COOLIFY }), 200);
      await same(g, 'none t3', verify({ uri: '/?t3', page: true }), 302);
      const page: RequestSpec = {
        path: '/_agentlab/view/adam',
        headers: { host: DOMAIN, ...signedIn(key, { user: 'local@localhost', admin: true }) },
      };
      await same(g, 'none view cookie', page, 303);
    });
  });
});
