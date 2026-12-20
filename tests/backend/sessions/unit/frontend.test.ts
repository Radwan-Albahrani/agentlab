// The T3 desktop's frontend on an address, not a name of ours (the edge's address over Cloudflare's private network, this
// machine's NetBird address): the hub's site over plain http, signed in with Access's token or the peer's address, and
// never sent to the HTTPS sign-in or redirected there.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { check, keyBytes } from '@agentlab/platform/auth';
import { SessionsNetbirdService, SessionsSecretsService } from '#backend/src/features/sessions/index.ts';
import { cluster, GATE_KEY, Harness, signingIn, token, type Reply } from '#tests/backend/support/gate/harness.ts';
import { FakeNetbird, TOKEN } from '#tests/support/netbird.ts';

const EDGE = '10.207.0.2';
const NB = '100.64.1.5'; // this machine's NetBird address
const PEER = '100.64.0.11'; // sara's device
const PORT = 8444;

let g: Harness;

afterEach(async () => {
  await g.close();
});

// Cloudflare private network with the frontend on; `https` is private HTTPS, `live` its redirect already on
async function warp(https: boolean, live: boolean): Promise<void> {
  g = new Harness();
  const data = cluster();
  data.auth.cloudflare = { ...data.auth.cloudflare, https, network: 'private' };
  data.hub = { ...data.hub, t3_frontend_port: 7193, t3_frontend_https_port: PORT };
  g.write(data);
  const folder = join(g.dir, 'gate-secrets');
  mkdirSync(folder);
  for (const [name, text] of [
    ['oidc-client-id', 'cid'],
    ['oidc-client-secret', 'shh'],
    ['session.key', GATE_KEY],
    ...(live ? [['https-live', 'now']] : []),
  ] as const) {
    writeFileSync(join(folder, name), text);
  }
  await g.use({ oidc: signingIn(folder) });
}

const asked = (
  o: { tok?: string; site?: string | null; proto?: string; cookie?: string; host?: string; uri?: string } = {},
) =>
  g.http('/verify', {
    'X-Forwarded-Host': o.host ?? `${EDGE}:${PORT}`,
    'X-Forwarded-Uri': o.uri ?? '/',
    'X-Forwarded-Proto': o.proto ?? 'http',
    'X-Agentlab-Site': o.site === null ? undefined : (o.site ?? 'hub'),
    'Cf-Access-Jwt-Assertion': o.tok,
    Cookie: o.cookie,
    'Sec-Fetch-Mode': 'navigate',
    Accept: 'text/html',
  });

const refused = (r: Reply): void => {
  expect(r.status).toBe(403);
  expect(r.header('location')).toBe('');
  expect(r.cookies()).toEqual([]);
};

describe.each([
  ['private network over http', false, false],
  ['private HTTPS before its redirect is on', true, false],
  ['private HTTPS with its redirect on', true, true],
])('Cloudflare private network, %s', (_name, https, live) => {
  test('a person Access signed in on the client gets the hub’s answer, signed, without a redirect', async () => {
    await warp(https, live);
    const r = await asked({ tok: token('sara@example.com') });
    expect(r.status).toBe(200);
    expect([r.header('x-agentlab-user'), r.header('x-agentlab-agent'), r.header('x-agentlab-admin')]).toEqual([
      'sara@example.com',
      'sara',
      '0',
    ]);
    if (https)
      expect(check(keyBytes(GATE_KEY), r.header('x-agentlab-proof'), 'sara@example.com', '0', 'sara')).toBe(true);
  });

  test('an admin is let in as on the hub', async () => {
    await warp(https, live);
    const r = await asked({ tok: token('boss@example.com') });
    expect([r.status, r.header('x-agentlab-admin')]).toEqual([200, '1']);
  });

  test('without Access’s token it is refused: no redirect to a sign-in, no cookie', async () => {
    await warp(https, live);
    refused(await asked());
    refused(await asked({ proto: 'https' }));
    // a browser session cookie of the HTTPS sign-in is not a way in on this address
    refused(await asked({ cookie: '__Host-agentlab_session=forged; CF_Authorization=nope' }));
  });

  test('someone with no agent and no admin role, or a forged token, is refused as on the hub', async () => {
    await warp(https, live);
    refused(await asked({ tok: token('stranger@example.com') }));
    refused(await asked({ tok: token('sara@example.com', { aud: ['other'] }) }));
  });

  test('this address is only the hub’s site: no other site, and no site at all, is served on it', async () => {
    await warp(https, live);
    const tok = token('sara@example.com');
    for (const site of ['agent', 'coolify', 'published', null]) refused(await asked({ tok, site }));
    expect((await asked({ tok, site: 'hook' })).status).toBe(404); // a webhook that is none: never a person's answer
  });

  test('the names keep their own rules: the main domain over HTTPS still signs in, never by this shortcut', async () => {
    await warp(https, live);
    const r = await asked({ tok: token('sara@example.com'), site: 'agent', host: 'agents.example.com', uri: '/x' });
    if (https && live) expect(r.status).toBe(308);
    else expect(r.status).toBe(200);
  });
});

describe('NetBird, on the machine’s own address', () => {
  async function netbird(): Promise<void> {
    const options = { mode: 'netbird', domain: 'box.netbird.example', hub: '', netbird: { address: NB } } as const;
    g = new Harness(options);
    const data = cluster(options);
    data.auth.ingress = 'netbird';
    data.hub = { ...data.hub, t3_frontend_port: 7193, t3_frontend_https_port: PORT };
    g.write(data);
    const folder = join(g.dir, 'gate-secrets');
    mkdirSync(folder);
    writeFileSync(join(folder, 'session.key'), GATE_KEY);
    writeFileSync(join(folder, 'netbird-token'), `${TOKEN}\n`);
    const fake = new FakeNetbird();
    fake.users = [{ id: 'idp|sara', email: 'sara@example.com' }];
    fake.peers = [{ ip: PEER, user: 'idp|sara' }];
    const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
    const secrets = SessionsSecretsService.make(folder);
    const nb = SessionsNetbirdService.make(secrets, logger, { fetch: fake.fetch, now: () => fake.now });
    await g.use({ oidc: signingIn(folder), netbird: nb });
  }

  const onAddress = (host: string, from: string, site: string | null = 'hub') =>
    g.http('/verify', {
      'X-Forwarded-Host': host,
      'X-Forwarded-Uri': '/',
      'X-Agentlab-Site': site ?? undefined,
      'X-Forwarded-For': from,
    });

  test('is the hub’s site for a peer: the peer’s address names the person, as on the shared name', async () => {
    await netbird();
    const r = await onAddress(`${NB}:${PORT}`, PEER);
    expect([r.status, r.header('x-agentlab-user'), r.header('x-agentlab-agent')]).toEqual([
      200,
      'sara@example.com',
      'sara',
    ]);
    expect(check(keyBytes(GATE_KEY), r.header('x-agentlab-proof'), 'sara@example.com', '0', 'sara')).toBe(true);
  });

  test('a stranger on the network, another address, or another site is refused', async () => {
    await netbird();
    expect((await onAddress(`${NB}:${PORT}`, '100.64.0.99')).status).toBe(403); // a peer nobody owns
    expect((await onAddress(`100.64.9.9:${PORT}`, PEER)).status).toBe(403); // not this machine's address
    expect((await onAddress(`${NB}:${PORT}`, PEER, 'agent')).status).toBe(403); // only the hub's site is on it
    expect((await onAddress(`${NB}:${PORT}`, PEER, null)).status).toBe(403); // and only by a site the edge stamps
  });
});
