import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { redeem, sessionCookies, signedIn, signIn } from './t3-web.ts';

// A T3 that takes one session cookie and one single-use credential, as the real one does.
const COOKIE = 't3_session_3773_abc';
let credentials = new Set<string>();
let redeemed: { ua: string; ip: string }[] = [];
let server: ReturnType<typeof Bun.serve>;
let base = '';

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === '/api/auth/session') {
        const ok = (req.headers.get('cookie') ?? '').split('; ').includes(`${COOKIE}=good`);
        return Response.json({ authenticated: ok, auth: { sessionCookieName: COOKIE } });
      }
      if (url.pathname === '/api/auth/browser-session' && req.method === 'POST') {
        const { credential } = (await req.json()) as { credential: string };
        if (!credentials.delete(credential)) return Response.json({ reason: 'invalid_credential' }, { status: 401 });
        redeemed.push({ ua: req.headers.get('user-agent') ?? '', ip: req.headers.get('x-forwarded-for') ?? '' });
        return Response.json(
          { authenticated: true },
          { headers: { 'set-cookie': `${COOKIE}=good; Path=/; HttpOnly; SameSite=Lax` } },
        );
      }
      return new Response('no', { status: 404 });
    },
  });
  base = `http://127.0.0.1:${server.port}`;
});

afterAll(() => server.stop(true));

beforeEach(() => {
  credentials = new Set(['ONE']);
  redeemed = [];
});

const browser = (cookie: string) => ({ cookie, userAgent: 'Phone/1', ip: '203.0.113.7' });

// Why the promise failed ('' when it didn't).
const why = (p: Promise<unknown>) =>
  p.then(
    () => '',
    (error: unknown) => (error instanceof Error ? error.message : 'failed'),
  );

describe('T3 browser sign-in', () => {
  test('only T3 session cookies are passed on', () => {
    expect(sessionCookies('agentlab_view=a; t3_session_3773_abc=x; __Host-agentlab_session=s; t3_session_1_z=y')).toBe(
      't3_session_3773_abc=x; t3_session_1_z=y',
    );
    expect(sessionCookies('')).toBe('');
  });

  test('a signed-in browser is left as it is: no pairing made', async () => {
    let minted = 0;
    const out = await signIn(base, browser(`other=1; ${COOKIE}=good`), () => {
      minted += 1;
      return Promise.resolve('ONE');
    });
    expect(out).toEqual([]);
    expect(minted).toBe(0);
  });

  test('a browser without a session is paired on the way, as itself', async () => {
    const out = await signIn(base, browser(`${COOKIE}=expired`), () => Promise.resolve('ONE'));
    expect(out).toEqual([`${COOKIE}=good; Path=/; HttpOnly; SameSite=Lax`]);
    expect(redeemed).toEqual([{ ua: 'Phone/1', ip: '203.0.113.7' }]);
    expect(await signedIn(base, `${COOKIE}=good`)).toBe(true);
  });

  test('a credential works once', async () => {
    await redeem(base, 'ONE', browser(''));
    expect(await why(redeem(base, 'ONE', browser('')))).toContain('refused');
  });

  test('a T3 that cannot be reached throws, so the caller opens it plainly', async () => {
    expect(await why(signIn('http://127.0.0.1:1', browser(`${COOKIE}=x`), () => Promise.resolve('ONE')))).not.toBe('');
  });
});
