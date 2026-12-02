// The Python launchers start each part the way its cases need, with the fakes patched in where they claim.
import { check, keyBytes } from '@agentlab/scope';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { describeParity } from './env.ts';
import { signedIn, writeCluster, writeSessionKey } from './fixtures.ts';
import { exchange } from './http.ts';
import { freePort, put, workdir, type Service } from './process.ts';
import { pythonAccounts, pythonAgentctl, pythonGate, pythonHub } from './python.ts';

function b64url(data: string | ArrayBuffer): string {
  return Buffer.from(typeof data === 'string' ? data : new Uint8Array(data)).toString('base64url');
}

// A Cloudflare Access stand-in: its certs and the tokens it would sign.
async function fakeAccess(): Promise<{ url: string; token: (email: string) => Promise<string>; stop: () => void }> {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  const { n, e } = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const server = Bun.serve({
    port: 0,
    fetch: () => Response.json({ keys: [{ kty: 'RSA', kid: 'k1', alg: 'RS256', use: 'sig', n, e }] }),
  });
  const token = async (email: string): Promise<string> => {
    const now = Math.floor(Date.now() / 1000);
    const head = b64url(JSON.stringify({ alg: 'RS256', kid: 'k1', typ: 'JWT' }));
    const claims = {
      email,
      aud: ['aud'],
      iss: 'https://example.cloudflareaccess.com',
      iat: now,
      nbf: now,
      exp: now + 600,
    };
    const body = `${head}.${b64url(JSON.stringify(claims))}`;
    const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', pair.privateKey, new TextEncoder().encode(body));
    return `${body}.${b64url(sig)}`;
  };
  return {
    url: `http://127.0.0.1:${server.port}/{team}/certs`,
    token,
    stop: () => {
      void server.stop(true);
    },
  };
}

describeParity('python launchers', () => {
  const services: Service[] = [];
  let w: ReturnType<typeof workdir>;
  let config: string;
  let secrets: string;
  let key: string;
  let access: Awaited<ReturnType<typeof fakeAccess>>;

  beforeAll(async () => {
    w = workdir('parity-py-');
    config = writeCluster(w.dir);
    secrets = join(w.dir, 'gate-secrets');
    mkdirSync(secrets, { mode: 0o700 });
    key = writeSessionKey(secrets);
    access = await fakeAccess();
  });
  afterAll(async () => {
    await Promise.all(services.map((s) => s.stop()));
    access.stop();
    w.remove();
  });

  test("the gate checks a token against the fake IdP's keys and signs its answer with the session key", async () => {
    const port = await freePort();
    services.push(await pythonGate({ port, config, secrets, jwks: access.url }));
    const r = await exchange(`http://127.0.0.1:${port}`, {
      path: '/verify',
      headers: {
        'x-forwarded-host': 'agents-hub.example.com',
        'x-forwarded-uri': '/',
        'cf-access-jwt-assertion': await access.token('Sara@Example.com'),
      },
    });
    expect([r.status, r.headers['x-agentlab-user'], r.headers['x-agentlab-admin']]).toEqual([
      200,
      'sara@example.com',
      '0',
    ]);
    const proof = r.headers['x-agentlab-proof'] ?? '';
    expect(check(keyBytes(key), proof, 'sara@example.com', '0', r.headers['x-agentlab-agent'] ?? '')).toBe(true);
    const denied = await exchange(`http://127.0.0.1:${port}`, {
      path: '/verify',
      headers: { 'x-forwarded-host': 'agents-hub.example.com', 'cf-access-jwt-assertion': 'junk' },
    });
    expect(denied.status).not.toBe(200);
  });

  test('the hub trusts the pass 2 headers signedIn() makes, and only those', async () => {
    const port = await freePort();
    const data = (name: string): string => {
      const dir = join(w.dir, 'hub', name);
      mkdirSync(dir, { recursive: true });
      return dir;
    };
    services.push(
      await pythonHub({
        port,
        env: {
          HUB_CONFIG: config,
          HUB_GATE_KEY: join(secrets, 'session.key'),
          NOTIFY_DATA: data('data'),
          SECRETS_DIR: data('secrets'),
          COMPANIONS_DIR: data('companions'),
          WATCH_DIR: data('watch'),
          RENDERED_DIR: data('rendered'),
        },
      }),
    );
    const base = `http://127.0.0.1:${port}`;
    expect((await exchange(base, { path: '/api/nav' })).status).toBe(403);
    expect(
      (await exchange(base, { path: '/api/nav', headers: signedIn(key, { user: 'sara@example.com' }) })).status,
    ).toBe(200);
    const forged = { ...signedIn(key, { user: 'sara@example.com' }), 'x-agentlab-user': 'adam@example.com' };
    expect((await exchange(base, { path: '/api/nav', headers: forged })).status).toBe(403);
    const admin = signedIn(key, { user: 'admin@example.com', admin: true });
    expect((await exchange(base, { path: '/api/manage', headers: admin })).status).toBe(200);
    expect(
      (await exchange(base, { path: '/api/manage', headers: signedIn(key, { user: 'sara@example.com' }) })).status,
    ).toBe(403);
  });

  test("the Accounts app serves its routes on the case's port from the case's home", async () => {
    const port = await freePort();
    const home = join(w.dir, 'agent-home');
    mkdirSync(home, { recursive: true });
    services.push(await pythonAccounts({ port, home, env: { AGENT_ID: 'sara', AGENT_OWNER: 'sara@example.com' } }));
    const r = await exchange(`http://127.0.0.1:${port}`, { path: '/api/onboarding' });
    expect(r.status).toBe(200);
    expect(r.body).toHaveProperty('done');
  });

  test("agentctl prints its one --json object for the case's cluster.toml", async () => {
    const toml = put(
      join(w.dir, 'cluster.toml'),
      [
        '[cluster]',
        'name = "example"',
        'domain = "agents.example.com"',
        'hub_domain = "agents-hub.example.com"',
        'data = "/srv/agentlab"',
        '[auth]',
        'admins = ["admin@example.com"]',
        '[[agents]]',
        'id = "sara"',
        'owner = "sara@example.com"',
        '',
      ].join('\n'),
    );
    const r = await pythonAgentctl(['--json', 'config'], { config: toml, env: { HOME: w.dir } });
    expect(r.json ?? r.stdout + r.stderr).toMatchObject({ ok: true, exit: 0, result: { config: { name: 'example' } } });
  });
});
