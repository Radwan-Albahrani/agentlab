// The hub's side of Docket (hub/tests/test_docket.py, now that Docket is its own service; the board itself is tested
// there): requests pass through with the gate's proof and nothing else, Home's rows come from Docket's counts for the
// viewer alone, and Docket's notices become pushes that never carry an issue's text.
import { beforeEach, describe, expect, test } from 'bun:test';
import { createECDH } from 'node:crypto';
import { b64 } from '../src/notify/webpush.ts';
import { overview } from '../src/screens/home.ts';
import { buildInternal, buildServer } from '../src/server.ts';
import { NEEDS_FRESH } from '../src/upstream/docket.ts';
import { DOCKET_PUBLISHED_HOST } from './fake.ts';
import { get, proved, testHub, useMode, viewAs, type TestHub } from './harness.ts';

type Json = Record<string, unknown>;

let t: TestHub;
beforeEach(() => {
  t = testHub();
});

function subscription(): { endpoint: string; keys: { p256dh: string; auth: string } } {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return {
    endpoint: 'https://push.example.com/send/d',
    keys: { p256dh: b64(ecdh.getPublicKey()), auth: b64(Buffer.alloc(16, 1)) },
  };
}

describe('forwarding', () => {
  test("a request reaches Docket with the gate's proof and only that", async () => {
    const sara = proved('sara@example.com');
    const headers = { ...sara, cookie: 'session=x', 'x-forwarded-for': '203.0.113.7' };
    const r = await get(t, '/api/docket/boards?mine=1', headers);
    expect(r.json).toEqual({ echo: { method: 'GET', url: '/api/docket/boards?mine=1' } });
    const asked = t.up.docketAsked.at(-1);
    expect(asked?.headers['x-agentlab-user']).toBe('sara@example.com');
    expect(asked?.headers['x-agentlab-proof']).toBe(sara['x-agentlab-proof']);
    expect(asked?.headers['cookie']).toBeUndefined();
    expect(asked?.headers['x-forwarded-for']).toBeUndefined();
  });

  test('a POST carries its body, and one from another site is refused', async () => {
    const body = { title: 'Ship it' };
    const sent = await t.app.inject({
      method: 'POST',
      url: '/api/docket/issues',
      headers: { host: 'hub.example.com', 'content-type': 'application/json', ...proved() },
      payload: JSON.stringify(body),
    });
    expect(sent.statusCode).toBe(200);
    expect(JSON.parse(t.up.docketAsked.at(-1)?.body ?? '{}')).toEqual(body);
    const cross = await t.app.inject({
      method: 'POST',
      url: '/api/docket/issues',
      headers: {
        host: 'hub.example.com',
        origin: 'https://evil.example',
        'content-type': 'application/json',
        ...proved(),
      },
      payload: JSON.stringify(body),
    });
    expect(cross.statusCode).toBe(403);
    const crossDelete = await t.app.inject({
      method: 'DELETE',
      url: '/api/docket/issues/ENG-12',
      headers: { host: 'hub.example.com', origin: 'https://evil.example', ...proved() },
    });
    expect(crossDelete.statusCode).toBe(403);
    expect(t.up.docketAsked).toHaveLength(1);
  });

  test("a board's version passes both ways: the browser keeps it and a same version is a 304 with no body", async () => {
    const first = await get(t, '/api/docket/board?board=ENG', proved());
    expect([first.status, first.headers['etag'], first.headers['cache-control']]).toEqual([
      200,
      'W/"v1"',
      'private, no-cache',
    ]);
    const again = await get(t, '/api/docket/board?board=ENG', { ...proved(), 'if-none-match': 'W/"v1"' });
    expect([again.status, again.body, again.headers['etag']]).toEqual([304, '', 'W/"v1"']);
    expect(t.up.docketAsked.at(-1)?.headers['if-none-match']).toBe('W/"v1"');
    const other = await get(t, '/api/docket/boards', proved()); // an answer with no version is never kept
    expect([other.headers['etag'], other.headers['cache-control']]).toEqual([undefined, 'no-store']);
  });

  test('an upload reaches Docket as bytes with its type, and a file comes back with how Docket says to show it', async () => {
    const file = Buffer.alloc(5 * 1024 * 1024, 1); // above the hub's 4 MB for everything else
    const sent = await t.app.inject({
      method: 'POST',
      url: '/api/docket/upload?board=ENG&name=a.png',
      headers: { host: 'hub.example.com', 'content-type': 'application/octet-stream', ...proved() },
      payload: file,
    });
    expect([sent.statusCode, sent.json<Json>()]).toEqual([
      200,
      { type: 'application/octet-stream', size: file.length },
    ]);
    const r = await t.app.inject({ method: 'GET', url: '/api/docket/attachment?id=x', headers: proved() });
    expect(r.statusCode).toBe(200);
    expect([...r.rawPayload]).toEqual([0x89, 0x50, 0x4e, 0x47]);
    expect(r.headers['content-type']).toBe('image/png');
    expect(r.headers['content-disposition']).toBe('inline; filename="shot.png"');
    expect(r.headers['content-security-policy']).toBe("default-src 'none'; sandbox");
    expect(r.headers['cross-origin-resource-policy']).toBe('same-origin');
    expect(r.headers['cache-control']).toBe('private, max-age=31536000, immutable');
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(r.headers['x-docket-own']).toBeUndefined();
    const plain = await get(t, '/api/docket/boards', proved());
    expect(plain.headers['cache-control']).toBe('no-store');
    expect(plain.headers['content-disposition']).toBeUndefined();
  });

  test("only the published listener reaches Docket's listener for the published port's person", async () => {
    const hub = testHub({
      HUB_PUBLISHED_OWNER: 'sara@example.com',
      HUB_DOCKET_PUBLISHED_URL: `http://${DOCKET_PUBLISHED_HOST}`,
    });
    useMode(hub, 'tailscale');
    const published = { ...hub, app: buildServer(hub.hub, { published: true }) };
    expect((await get(published, '/api/docket/boards')).status).toBe(200);
    expect((await get(hub, '/api/docket/boards')).status).toBe(403); // the listener companions and the edge reach
    expect((await get(hub, '/api/docket/boards', proved('sara@example.com'))).status).toBe(200);
    expect(hub.up.docketListeners).toEqual([DOCKET_PUBLISHED_HOST, 'docket']);
  });

  test('nobody unproven reaches Docket, and Docket down says so', async () => {
    const { 'x-agentlab-proof': _proof, ...unproven } = proved('sara@example.com');
    const signedIn = testHub(); // in a signed-in mode, where the gate's proof decides
    useMode(signedIn, 'cloudflare-access');
    expect((await get(signedIn, '/api/docket/boards', unproven)).status).toBe(403);
    expect(signedIn.up.docketAsked).toEqual([]);
    t.up.down.add('docket');
    const down = await get(t, '/api/docket/boards', proved());
    expect([down.status, (down.json as Json)['error']]).toEqual([502, 'Docket is not reachable right now.']);
  });
});

describe("Home's Docket rows", () => {
  test("issues waiting on their owner are in the owner's needs-you alone", async () => {
    t.up.docketNeeds['sara@example.com'] = { waiting: 3, unread: 2, unreadAt: 1, failed: 0 };
    const rows = async (email: string): Promise<Json[]> =>
      ((await overview(viewAs(t, email))) as { needs: Json[] }).needs.filter((n) =>
        String(n['title']).includes('Docket'),
      );
    const hers = new Map((await rows('sara@example.com')).map((n) => [n['title'], n]));
    expect(new Set(hers.keys())).toEqual(new Set(['3 Docket issues wait on you', '2 new on Docket for you']));
    expect(hers.get('3 Docket issues wait on you')?.['count']).toBe(3); // counted
    expect(hers.get('2 new on Docket for you')?.['to']).toBe('/docket?inbox=1'); // shown, not counted
    expect(await rows('admin@example.com')).toEqual([]);
    const sara = proved('sara@example.com');
    const attention = ((await get(t, '/api/nav', sara)).json as { attention: number }).attention;
    await Bun.sleep(NEEDS_FRESH); // the hub's last look at Docket has gone stale
    t.up.docketNeeds['sara@example.com'] = { waiting: 0, unread: 2, unreadAt: 1, failed: 0 };
    expect(((await get(t, '/api/nav', sara)).json as { attention: number }).attention).toBe(attention - 3);
  });

  test("a run stuck in the queue is in its owner's needs-you, counted, with a way to it", async () => {
    t.up.docketNeeds['sara@example.com'] = { waiting: 0, unread: 0, unreadAt: null, failed: 0, stuck: 1 };
    const needs = ((await overview(viewAs(t, 'sara@example.com'))) as { needs: Json[] }).needs;
    const row = needs.find((n) => n['title'] === '1 Docket run hasn’t started');
    expect(row).toMatchObject({ tone: 'bad', count: 1, to: '/docket' });
    expect(String(row?.['detail'])).toContain('try again');
  });

  test("a run its agent can resume is in its owner's needs-you, counted, with Resume and Dismiss on its issue", async () => {
    const resumes = [{ issue: 'ENG-6250', board: 'ENG', stage: 'stopped' as const, kind: 'approved' as const }];
    t.up.docketNeeds['sara@example.com'] = { waiting: 0, unread: 0, unreadAt: null, failed: 0, resumes };
    const sara = proved('sara@example.com');
    const before = ((await get(t, '/api/nav', sara)).json as { attention: number }).attention;
    const needs = ((await overview(viewAs(t, 'sara@example.com'))) as { needs: Json[] }).needs;
    const row = needs.find((n) => n['title'] === 'ENG-6250 stopped after its plan was approved');
    expect(row).toMatchObject({ tone: 'warn', count: 1, to: '/docket/ENG-6250' });
    expect(((row?.['actions'] ?? []) as Json[]).map((a) => [a['label'], a['url'], a['body']])).toEqual([
      ['Resume · back to work', '/api/docket/resume', { issue: 'ENG-6250' }],
      ['Dismiss', '/api/docket/dismiss-resume', { issue: 'ENG-6250' }],
    ]);
    expect(String(row?.['detail'])).toContain('Resume goes back to work');
    expect(String(row?.['detail'])).toContain('approved plan');
    await Bun.sleep(NEEDS_FRESH);
    t.up.docketNeeds['sara@example.com'] = { waiting: 0, unread: 0, unreadAt: null, failed: 0, resumes: [] };
    expect(((await get(t, '/api/nav', sara)).json as { attention: number }).attention).toBe(before - 1);
  });

  test('a run whose PR was in review resumes to review it again, and its row says so', async () => {
    const resumes = [{ issue: 'ENG-7', board: 'ENG', stage: 'failed' as const, kind: 'review' as const }];
    t.up.docketNeeds['sara@example.com'] = { waiting: 0, unread: 0, unreadAt: null, failed: 0, resumes };
    const needs = ((await overview(viewAs(t, 'sara@example.com'))) as { needs: Json[] }).needs;
    const row = needs.find((n) => n['title'] === 'ENG-7 failed with its PR in review');
    expect(String(row?.['detail'])).toBe(
      'Its PR is open and its chat holds the plan: Resume has it reviewed again, Dismiss leaves it as it is.',
    );
    expect(((row?.['actions'] ?? []) as Json[]).map((a) => a['label'])).toEqual(['Resume · review again', 'Dismiss']);
    await Bun.sleep(NEEDS_FRESH);
    t.up.docketNeeds['sara@example.com'] = { waiting: 0, unread: 0, unreadAt: null, failed: 0, resumes: [] };
  });

  test('Home goes on when Docket does not answer', async () => {
    t.up.down.add('docket');
    const needs = ((await overview(viewAs(t, 'sara@example.com'))) as { needs: Json[] }).needs;
    expect(needs.filter((n) => String(n['title']).includes('Docket'))).toEqual([]);
  });
});

describe("Docket's notices", () => {
  test("one push to each of the person's devices, naming the issue but never its text", async () => {
    t.hub.webpush.subscribe('sara@example.com', subscription());
    const notice = { person: 'Sara@example.com', kind: 'mention', issue: 'ENG-12', board: 'eng', unread: 4 };
    const r = await t.internal.inject({ method: 'POST', url: '/api/docket-notify', payload: notice });
    expect(r.statusCode).toBe(200);
    expect(t.background.pushes).toEqual([
      {
        person: 'sara@example.com',
        endpoint: 'https://push.example.com/send/d',
        case: 'docket/eng/ENG-12',
        message: {
          title: 'Docket · ENG-12',
          body: 'Someone mentioned you',
          url: '/docket?issue=ENG-12',
          tag: 'docket/eng/ENG-12',
          badge: 4,
        },
      },
    ]);
    const invite = { person: 'sara@example.com', kind: 'invite', issue: '', board: 'eng', unread: 5 };
    await t.internal.inject({ method: 'POST', url: '/api/docket-notify', payload: invite });
    expect(t.background.pushes.at(-1)?.message).toMatchObject({ title: 'Docket · eng', url: '/docket?inbox=1' });
    const closed = { person: 'sara@example.com', kind: 'status', issue: 'ENG-12', board: 'eng', unread: 6 };
    await t.internal.inject({ method: 'POST', url: '/api/docket-notify', payload: closed });
    expect(t.background.pushes.at(-1)?.message).toEqual({
      title: 'Docket · ENG-12',
      body: 'An issue you follow is closed',
      url: '/docket?issue=ENG-12',
      tag: 'docket/eng/ENG-12',
      badge: 6,
    });
  });

  test('an ask (a run waiting on its owner) also pings their iPhone once, with no text of the issue', async () => {
    t.hub.phones.update('sara@example.com', { device_key: 'SaraKey' });
    const ask = { person: 'sara@example.com', kind: 'ask', issue: 'ENG-12', board: 'eng', unread: 1 };
    await t.internal.inject({ method: 'POST', url: '/api/docket-notify', payload: ask });
    expect(t.background.pings).toHaveLength(1);
    expect(t.background.pings[0]).toMatchObject({
      person: 'sara@example.com',
      title: '✋ Docket · ENG-12',
      body: 'Your agent asks you about an issue',
      level: 'timeSensitive',
    });
    const mention = { ...ask, kind: 'mention' };
    await t.internal.inject({ method: 'POST', url: '/api/docket-notify', payload: mention });
    expect(t.background.pings).toHaveLength(1); // only what waits on them pings the phone
  });

  test('an ask pings nobody whose phone is muted, unlinked or needs registering again', async () => {
    const ask = { person: 'sara@example.com', kind: 'ask', issue: 'ENG-12', board: 'eng', unread: 1 };
    await t.internal.inject({ method: 'POST', url: '/api/docket-notify', payload: ask }); // unlinked
    t.hub.phones.update('sara@example.com', { device_key: 'SaraKey', muted: true });
    await t.internal.inject({ method: 'POST', url: '/api/docket-notify', payload: ask });
    t.hub.phones.update('sara@example.com', {
      muted: false,
      reregister: { at: 1, reason: 'device token invalid' },
    });
    await t.internal.inject({ method: 'POST', url: '/api/docket-notify', payload: ask });
    expect(t.background.pings).toEqual([]);
  });

  test("only Docket's own address is heard: an agent on the same network pushes to nobody", async () => {
    t.hub.webpush.subscribe('sara@example.com', subscription());
    const notice = { person: 'sara@example.com', kind: 'mention', issue: 'ENG-12', board: 'eng', unread: 1 };
    const elsewhere = buildInternal(t.hub, '192.0.2.10');
    const refused = await elsewhere.inject({ method: 'POST', url: '/api/docket-notify', payload: notice });
    expect(refused.statusCode).toBe(403);
    expect((await elsewhere.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
    expect(t.background.pushes).toEqual([]);
    const docket = buildInternal(t.hub, '127.0.0.1');
    const heard = await docket.inject({ method: 'POST', url: '/api/docket-notify', payload: notice });
    expect(heard.statusCode).toBe(200);
    const mapped = {
      method: 'POST' as const,
      url: '/api/docket-notify',
      payload: notice,
      remoteAddress: '::ffff:127.0.0.1',
    };
    expect((await docket.inject(mapped)).statusCode).toBe(200);
    expect(t.background.pushes).toHaveLength(2);
  });

  test('a notice the contract refuses sends nothing', async () => {
    t.hub.webpush.subscribe('sara@example.com', subscription());
    const bad = { person: 'sara@example.com', kind: 'gossip', issue: 'ENG-12', board: 'eng', unread: 1 };
    expect((await t.internal.inject({ method: 'POST', url: '/api/docket-notify', payload: bad })).statusCode).toBe(400);
    expect(t.background.pushes).toEqual([]);
  });
});
