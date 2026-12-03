// Web push for what needs you (hub/tests/test_push.py): each person's own subscriptions, one notification per new case
// (never the message), encrypted as RFC 8291 says and signed with the hub's VAPID key; and the queue's senders.
import { beforeEach, describe, expect, test } from 'bun:test';
import { createDecipheriv, createECDH, createPublicKey, hkdfSync, verify } from 'node:crypto';
import { sendBark, sendWebPush, type Senders } from '../src/queue.ts';
import { ping } from '../src/notify/bark.ts';
import { Pusher } from '../src/notify/pusher.ts';
import { b64, encrypt, unb64, type Subscription } from '../src/notify/webpush.ts';
import { waitingCases } from '../src/screens/home.ts';
import { get, post, proved, refusal, testHub, viewAs, type TestHub } from './harness.ts';

let t: TestHub;
beforeEach(() => {
  t = testHub();
});

// A browser's side: its key, its auth secret and the subscription it hands the hub.
function browser(): { ecdh: ReturnType<typeof createECDH>; auth: Buffer; sub: Subscription } {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const auth = Buffer.from('0123456789abcdef');
  const keys = { p256dh: b64(ecdh.getPublicKey()), auth: b64(auth) };
  return { ecdh, auth, sub: { endpoint: 'https://push.example.com/send/abc', keys } as Subscription };
}

// What the browser does with a push (RFC 8291), to check the hub's side.
function decrypt(ecdh: ReturnType<typeof createECDH>, auth: Buffer, body: Buffer): Buffer {
  const salt = body.subarray(0, 16);
  const n = body[20] ?? 0;
  const asPublic = body.subarray(21, 21 + n);
  const ciphertext = body.subarray(21 + n);
  const uaPublic = ecdh.getPublicKey();
  const shared = ecdh.computeSecret(asPublic);
  const info = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]);
  const ikm = Buffer.from(hkdfSync('sha256', shared, auth, info, 32));
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const decipher = createDecipheriv('aes-128-gcm', cek, nonce);
  decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16));
  const plain = Buffer.concat([decipher.update(ciphertext.subarray(0, ciphertext.length - 16)), decipher.final()]);
  expect(plain.at(-1)).toBe(2);
  return plain.subarray(0, -1);
}

function senders(fetcher: typeof fetch): Senders {
  return { webpush: t.hub.webpush, bark: t.hub.bark, phones: t.hub.phones, askBox: t.hub.companionApi, fetch: fetcher };
}

describe('web push', () => {
  test('a push reads back in the browser, and its signature holds', () => {
    const { ecdh, auth, sub } = browser();
    expect(decrypt(ecdh, auth, encrypt(sub, Buffer.from('{"title": "x"}'))).toString()).toBe('{"title": "x"}');
    const [token = '', k = ''] = t.hub.webpush
      .vapid(sub.endpoint)
      .replace(/^vapid t=/, '')
      .split(', k=');
    const [head = '', claims = '', sig = ''] = token.split('.');
    expect((JSON.parse(unb64(claims).toString()) as { aud: string }).aud).toBe('https://push.example.com');
    const raw = unb64(k);
    const jwk = { kty: 'EC', crv: 'P-256', x: b64(raw.subarray(1, 33)), y: b64(raw.subarray(33, 65)) };
    const signer = createPublicKey({ key: jwk, format: 'jwk' });
    const holds = verify(
      'sha256',
      Buffer.from(`${head}.${claims}`),
      { key: signer, dsaEncoding: 'ieee-p1363' },
      unb64(sig),
    );
    expect(holds).toBe(true);
    expect(k).toBe(t.hub.webpush.publicKey()); // one key, kept
  });

  test("subscriptions are each person's own", async () => {
    const { sub } = browser();
    const insecure = await post(t, '/api/push/subscribe', { subscription: { endpoint: 'http://insecure' } }, proved());
    expect(insecure.status).toBe(400);
    expect((await post(t, '/api/push/subscribe', { subscription: sub }, proved())).status).toBe(200);
    expect(((await get(t, '/api/push', proved())).json as { devices: number }).devices).toBe(1);
    expect(((await get(t, '/api/push', proved('sara@example.com'))).json as { devices: number }).devices).toBe(0);
    expect(t.hub.webpush.people()).toContain('admin@example.com');
  });

  test('one notification per new case, with who and where but never the message', async () => {
    const cases = waitingCases(viewAs(t), 'admin@example.com'); // scout works for the admin agent
    expect(new Set(Object.keys(cases))).toEqual(new Set(['scout/t2', 'scout/ask|C0REQ:7.1']));
    const omar = cases['scout/ask|C0REQ:7.1'] ?? {};
    expect([omar['title'], omar['body']]).toEqual(['Scout needs your OK', 'Omar is waiting']);
    expect(omar['url']).toBe('/?decision=scout%2Fask%7CC0REQ%3A7.1');
    expect(waitingCases(viewAs(t), 'sara@example.com')).toEqual({}); // not hers

    const { sub } = browser();
    t.hub.webpush.subscribe('admin@example.com', sub);
    const waiting: Record<string, Record<string, unknown>> = { ...cases };
    const pusher = new Pusher(t.hub.webpush, t.background, () => Promise.resolve({ ...waiting }));
    await pusher.check('admin@example.com'); // what waits already: no backlog
    waiting['scout/t9'] = { title: 'Scout needs your OK', body: 'Sara is waiting', url: '/' };
    await pusher.check('admin@example.com');
    await pusher.check('admin@example.com'); // still waiting: not again
    expect(t.background.pushes.map((p) => [p.message['tag'], p.message['badge'], p.case])).toEqual([
      ['scout/t9', 3, 'scout/t9'],
    ]);
    expect(t.background.pushes[0]?.endpoint).toBe(sub.endpoint);
  });

  test('a subscription the push service calls gone is dropped', async () => {
    const { sub } = browser();
    t.hub.webpush.subscribe('gone@example.com', sub);
    const gone = (() => Promise.resolve(new Response('', { status: 410 }))) as unknown as typeof fetch;
    const job = {
      person: 'gone@example.com',
      endpoint: sub.endpoint,
      case: 'c',
      message: { title: 't', body: '', url: '/' },
    };
    expect(await refusal(sendWebPush(senders(gone), job))).toContain('gone');
    expect(t.hub.webpush.subscriptions('gone@example.com')).toEqual([]);
    expect(await sendWebPush(senders(gone), job)).toBe('the device unsubscribed');
  });

  test('a push the service takes is sent; one it refuses is tried again', async () => {
    const { sub } = browser();
    t.hub.webpush.subscribe('admin@example.com', sub);
    const job = { person: 'admin@example.com', endpoint: sub.endpoint, case: 'c', message: { title: 't' } };
    const took = (() => Promise.resolve(new Response('', { status: 201 }))) as unknown as typeof fetch;
    expect(await sendWebPush(senders(took), job)).toBe('sent');
    const busy = (() => Promise.resolve(new Response('', { status: 503 }))) as unknown as typeof fetch;
    expect(await refusal(sendWebPush(senders(busy), job))).toContain('503');
    expect(t.hub.webpush.subscriptions('admin@example.com')).toHaveLength(1); // kept for the next try
  });
});

describe('Bark', () => {
  test('a ping goes to the phone and is logged once it went, or on its last try', async () => {
    t.hub.phones.update('sara@example.com', { device_key: 'SaraKey' });
    const p = ping({ person: 'sara@example.com', title: 'Agents · lab', body: 'Done.' });
    expect(await sendBark(senders(t.up.fetch), p, { attemptsMade: 0, opts: { attempts: 3 } })).toBe('sent');
    expect(t.up.barkPushes.at(-1)).toMatchObject({ device_key: 'SaraKey', title: 'Agents · lab', body: 'Done.' });
    expect(t.hub.bark.history('sara@example.com').map((s) => s.ok)).toEqual([true]);
    t.up.barkAnswer = { status: 500, body: { code: 500, message: 'busy' } };
    expect(await refusal(sendBark(senders(t.up.fetch), p, { attemptsMade: 0, opts: { attempts: 3 } }))).toContain(
      'busy',
    );
    expect(t.hub.bark.history('sara@example.com')).toHaveLength(1); // a try that will be retried is not logged
    await refusal(sendBark(senders(t.up.fetch), p, { attemptsMade: 2, opts: { attempts: 3 } }));
    expect(t.hub.bark.history('sara@example.com').map((s) => s.ok)).toEqual([false, true]);
  });

  test('nothing goes to a person without a linked phone', async () => {
    const p = ping({ person: 'nobody@example.com', title: 't', body: 'b' });
    expect(await refusal(sendBark(senders(t.up.fetch), p, { attemptsMade: 0, opts: {} }))).toContain('no device key');
    expect(t.up.barkPushes).toEqual([]);
  });
});
