import { describe, expect, test } from 'bun:test';
import * as onboarding from './onboarding.ts';
import * as pairing from './pairing.ts';
import { SignIns } from './signin.ts';
import { testCtx, type TestCtx } from './testing.ts';

describe('onboarding', () => {
  test('finishing needs an AI sign-in, and done needs the finish', async () => {
    const ctx = testCtx();
    const signedIn: Record<string, boolean> = { claude: false, codex: false, github: false };
    const signIns = new SignIns(ctx);
    signIns.check = (flow) => Promise.resolve({ signedIn: signedIn[flow] ?? false, detail: '' });
    const fresh = async () => {
      for (const f of Object.keys(signedIn)) await signIns.refresh(f);
    };
    expect(await onboarding.finish(ctx, signIns)).toBe('Sign in to Claude Code or Codex first.');
    expect((await onboarding.state(ctx, signIns)).done).toBe(false);
    signedIn['codex'] = true;
    await fresh();
    const st = await onboarding.state(ctx, signIns);
    expect([st.ready, st.done]).toEqual([true, false]);
    expect(st.steps.map((s) => s.id)).toEqual(['claude', 'codex', 'connectors', 'github']);
    expect(await onboarding.finish(ctx, signIns)).toBe('');
    expect((await onboarding.state(ctx, signIns)).done).toBe(true);
    signedIn['codex'] = false;
    await fresh();
    expect((await onboarding.state(ctx, signIns)).done).toBe(false);
  });
});

function t3(): TestCtx {
  const ctx = testCtx({ domain: 'agents.example.com', pairHost: '', authMode: 'cloudflare-access', published: '' });
  return ctx;
}

const made = (token = 'tok123') => ({
  code: 0,
  out: JSON.stringify({ id: 'p1', token, expiresAt: '2026-01-01T00:05:00Z' }),
});

describe('pairing', () => {
  test('a browser link is on the cluster domain', async () => {
    const ctx = t3();
    ctx.sh.replies.set('t3 auth pairing create', made());
    const out = await pairing.pair(ctx, 'browser', 'my laptop');
    expect(out).toMatchObject({ available: true, url: 'https://agents.example.com/pair#token=tok123' });
    expect(ctx.sh.ran[0]).toContain("--ttl 5m --label 'my laptop' --base-url 'https://agents.example.com'");
  });

  test('the app needs a pair host, except on a tailnet', async () => {
    const ctx = t3();
    ctx.sh.replies.set('t3 auth pairing create', made());
    expect((await pairing.pair(ctx, 'app', 'phone')).available).toBe(false);
    expect(ctx.sh.ran).toEqual([]);
    ctx.env.pairHost = 'sara-t3.example.com';
    const out = await pairing.pair(ctx, 'app', 'phone');
    expect(out).toMatchObject({ url: 'https://sara-t3.example.com/pair#token=tok123' });
    expect(ctx.sh.ran[0]).toContain('--ttl 10m');
    ctx.env.pairHost = '';
    ctx.env.authMode = 'tailscale';
    expect(await pairing.pair(ctx, 'app', 'phone')).toMatchObject({ available: true });
    expect(JSON.stringify(await pairing.pair(ctx, 'app', 'phone'))).toContain('https://agents.example.com/pair#token=');
  });

  test("a published T3's links use the hub page's host and the port", async () => {
    const ctx = t3();
    ctx.sh.replies.set('t3 auth pairing create', made());
    ctx.env.published = 't3=7101,browser=7103';
    for (const kind of ['browser', 'app'] as const) {
      expect(await pairing.pair(ctx, kind, 'phone', 'Homebox.Tailnet.ts.net')).toMatchObject({
        url: 'http://homebox.tailnet.ts.net:7101/pair#token=tok123',
      });
    }
    expect(ctx.sh.ran.at(-1)).toContain("--base-url 'http://homebox.tailnet.ts.net:7101'");
    for (const bad of ['evil.com:80', 'evil.com/x', 'a b', "x';rm", '']) {
      expect(JSON.stringify(await pairing.pair(ctx, 'browser', '', bad))).toContain('https://agents.example.com/');
    }
    ctx.env.published = '';
    expect(JSON.stringify(await pairing.pair(ctx, 'browser', '', 'homebox'))).toContain('https://agents.example.com/');
  });

  test("the hub's short tailnet name pairs on the full name, so the app holds a Tailscale route, not a LAN one", async () => {
    const ctx = t3();
    ctx.sh.replies.set('t3 auth pairing create', made());
    ctx.env.domain = 'homebox.tailnet.ts.net';
    ctx.env.authMode = 'tailscale';
    ctx.env.published = 't3=7181';
    for (const kind of ['browser', 'app'] as const) {
      expect(await pairing.pair(ctx, kind, 'phone', 'Homebox')).toMatchObject({
        url: 'http://homebox.tailnet.ts.net:7181/pair#token=tok123',
      });
    }
    expect(ctx.sh.ran.at(-1)).toContain("--base-url 'http://homebox.tailnet.ts.net:7181'");
    for (const [page, base] of [
      ['192.0.2.10', 'http://192.0.2.10:7181'],
      ['otherbox', 'http://otherbox:7181'],
      ['home', 'http://home:7181'],
    ]) {
      expect(await pairing.pair(ctx, 'app', 'phone', page)).toMatchObject({ url: `${base}/pair#token=tok123` });
    }
  });

  test('T3 failing to make a link says so', async () => {
    const ctx = t3();
    ctx.sh.replies.set('t3 auth pairing create', { code: 1, out: 'unknown' });
    expect((await pairing.pair(ctx, 'browser', '')).available).toBe(false);
  });

  test('devices are paired sessions only, and revoke checks the session is one', async () => {
    const ctx = t3();
    const sessions = [
      { sessionId: 'd1', subject: 'one-time-token', client: { label: 'phone', ipAddress: '10.0.0.5' } },
      { sessionId: 'b1', subject: 'mcp-client', client: { label: 'companion answer' } },
    ];
    ctx.sh.replies.set('t3 auth session list', { code: 0, out: JSON.stringify(sessions) });
    ctx.sh.replies.set('t3 auth session revoke', { code: 0, out: '' });
    expect((await pairing.devices(ctx)).map((d) => d.id)).toEqual(['d1']);
    expect(await pairing.revoke(ctx, 'b1')).toBe(pairing.NO_DEVICE);
    expect(await pairing.revoke(ctx, 'd1')).toBe('');
    expect(ctx.sh.ran.at(-1)).toBe("t3 auth session revoke 'd1'");
  });
});
