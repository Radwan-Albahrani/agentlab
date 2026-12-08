// What agentlab-local says to the hub's relay, against a fake one served here.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { forget, HubRefused, pair, relayOrigin, report } from '#local/src/features/hub/index.ts';
import type { Config } from '#local/src/utils/config.ts';

const TOKEN = 'ab'.repeat(32);
const calls: { path: string; auth: string | null; body: unknown }[] = [];
let server: ReturnType<typeof Bun.serve>;
let origin = '';

beforeAll(() => {
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: async (req) => {
      const path = new URL(req.url).pathname;
      calls.push({ path, auth: req.headers.get('authorization'), body: await req.json() });
      if (path === '/local/pair') {
        return Response.json({ id: '0123456789abcdef', token: TOKEN });
      }
      if (path.endsWith('/report')) return Response.json({ ok: true });
      if (path.endsWith('/forget')) {
        return Response.json(
          { jsonrpc: '2.0', error: { code: -32001, message: 'Unauthorized' }, id: null },
          { status: 401 },
        );
      }
      return new Response('no', { status: 500 });
    },
  });
  origin = `http://127.0.0.1:${server.port}`;
});

afterAll(async () => {
  await server.stop(true);
});

const c = (): Config => ({
  version: 2,
  name: 'laptop',
  level: 'files',
  folders: ['/x'],
  port: 8000,
  token: TOKEN,
  hub: origin,
  id: '0123456789abcdef',
});

describe('the hub’s relay, from this computer', () => {
  test('pairing sends the code and gets the id and token', async () => {
    const got = await pair(origin, { code: 'ABCD-2345', agent: 'sara', name: 'laptop' });
    expect(got).toEqual({ id: '0123456789abcdef', token: TOKEN });
    expect(calls.at(-1)).toEqual({
      path: '/local/pair',
      auth: null,
      body: { code: 'ABCD-2345', agent: 'sara', name: 'laptop' },
    });
  });

  test('a report is signed with the token and names the tunnel', async () => {
    await report(c(), { url: 'https://a.trycloudflare.com', why: '' });
    expect(calls.at(-1)).toEqual({
      path: '/local/0123456789abcdef/report',
      auth: `Bearer ${TOKEN}`,
      body: { url: 'https://a.trycloudflare.com', why: '' },
    });
  });

  test('a refusal says what the hub said, with its status; a hub that does not answer says so', async () => {
    const refused = await forget(c()).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(HubRefused);
    expect((refused as HubRefused).message).toBe('Unauthorized');
    expect((refused as HubRefused).status).toBe(401);
    const closed = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
    const gone = `http://127.0.0.1:${closed.port}`;
    await closed.stop(true);
    const down = await report({ ...c(), hub: gone }, { url: 'https://a.trycloudflare.com', why: '' }).catch(
      (e: unknown) => e,
    );
    expect((down as HubRefused).status).toBe(0);
    expect((down as HubRefused).message).toContain('did not answer');
  });

  test('the relay’s address is https, or http only on this computer, with no path', () => {
    expect(relayOrigin('https://relay.example.com/')).toBe('https://relay.example.com');
    expect(relayOrigin('relay.example.com')).toBe('https://relay.example.com');
    expect(relayOrigin('http://localhost:7190')).toBe('http://localhost:7190');
    expect(relayOrigin('http://relay.example.com')).toBeUndefined();
    expect(relayOrigin('ftp://relay.example.com')).toBeUndefined();
    expect(relayOrigin('')).toBeUndefined();
  });
});
