// The owner's T3 Connect link: the admin's setting bounds what can be started, and T3's CLI is all that holds it.
import { describe, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { connect, disconnect, t3LinkOf } from '#backend/src/features/sign-ins/utils/t3.ts';
import { testCtx, type TestCtx } from '#tests/support/accounts/agent.ts';

const SCREEN = `T3 Connect
Sign in to T3 Connect. Open on any device:
  https://connect.example.com/device?user_code=ABCD-EFGH
Code: ABCD-EFGH
Waiting for approval. Expires in 10 min. Ctrl+C cancels.
`;

function ctxWith(t3Connect: string, status?: Record<string, unknown>): TestCtx {
  const ctx = testCtx({ t3Connect });
  if (status) ctx.sh.replies.set('t3 connect status', { code: 0, out: JSON.stringify(status) });
  return ctx;
}

describe('T3 Connect sign-in', () => {
  test('off refuses every start and asks T3 nothing', async () => {
    const ctx = ctxWith('');
    expect(await connect(ctx, 'publish')).toContain('turned T3 Connect off');
    expect(await connect(ctx, 'remote')).toContain('turned T3 Connect off');
    expect((await t3LinkOf(ctx)).state).toBe('off');
    expect(ctx.sessions.calls).toEqual([]);
    expect(ctx.sh.ran).toEqual([]);
  });

  test('notifications only refuses a remote link and links publish-only', async () => {
    const ctx = ctxWith('publish');
    expect(await connect(ctx, 'remote')).toContain('notifications only');
    expect(ctx.sessions.calls).toEqual([]);
    expect(await connect(ctx, 'publish')).toBe('');
    expect(ctx.sessions.calls.at(-1)).toEqual(['start', 't3', 't3 connect link --publish-only --headless']);
  });

  test('remote access links with access, only where the admin allows it', async () => {
    const ctx = ctxWith('true');
    expect(await connect(ctx, 'remote')).toBe('');
    expect(ctx.sessions.calls.at(-1)).toEqual(['start', 't3', 't3 connect link --headless && t3 connect publish']);
  });

  test('waiting shows the link and the code', async () => {
    const ctx = ctxWith('publish');
    await connect(ctx, 'publish');
    ctx.sessions.screens.set('t3', SCREEN);
    const link = await t3LinkOf(ctx);
    expect([link.state, link.url, link.code]).toEqual([
      'waiting',
      'https://connect.example.com/device?user_code=ABCD-EFGH',
      'ABCD-EFGH',
    ]);
  });

  test('approved waits for T3 to restart, then is connected', async () => {
    const approved = { desired: true, authenticated: true, linked: false, linkMode: 'publish_only' };
    expect((await t3LinkOf(ctxWith('publish', approved))).state).toBe('restarting');
    const linked = { ...approved, linked: true };
    const link = await t3LinkOf(ctxWith('publish', linked));
    expect([link.state, link.mode, link.url, link.code]).toEqual(['connected', 'publish_only', '', '']);
  });

  test('a link has remote access only with a stored tunnel, whatever linkMode says', async () => {
    const app = { linked: true, linkMode: 'managed', publishAgentActivity: true }; // as for a link made in an app
    const ctx = ctxWith('true', app);
    expect((await t3LinkOf(ctx)).mode).toBe('publish_only');
    mkdirSync(ctx.paths.t3Secrets, { recursive: true });
    writeFileSync(join(ctx.paths.t3Secrets, 'cloud-endpoint-runtime-config.bin'), '{}');
    expect((await t3LinkOf(ctx)).mode).toBe('managed');
  });

  test('a notifications link with activity off reads as off', async () => {
    const ctx = ctxWith('publish', { linked: true, publishAgentActivity: false });
    expect((await t3LinkOf(ctx)).state).toBe('none');
  });

  test('a command that ended with nothing linked failed; a revoked link is not connected', async () => {
    const ctx = ctxWith('publish', { desired: false, linked: false });
    ctx.sessions.screens.set('t3', 'T3 Connect\nThe code expired.\n[login finished]');
    expect((await t3LinkOf(ctx)).state).toBe('failed');
    expect((await t3LinkOf(ctxWith('publish', { linked: true, revoked: true }))).state).toBe('none');
  });

  test('disconnect stops the sign-in, stops publishing and signs out', async () => {
    const ctx = ctxWith('publish');
    await connect(ctx, 'publish');
    expect(await disconnect(ctx)).toBe('');
    expect(ctx.sessions.calls.at(-1)).toEqual(['stop', 't3']);
    expect(ctx.sh.ran).toEqual(['t3 connect publish --disable', 't3 connect logout']);
    ctx.sh.replies.set('t3 connect logout', { code: 1, out: 'no' });
    expect(await disconnect(ctx)).toContain('could not disconnect');
  });
});
