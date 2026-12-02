import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import * as connectors from './connectors.ts';
import { testCtx, type TestCtx } from './testing.ts';

function home(): TestCtx {
  const ctx = testCtx();
  mkdirSync(dirname(ctx.paths.codexConfig), { recursive: true });
  return ctx;
}

function codex(ctx: TestCtx): Record<string, unknown> {
  return Bun.TOML.parse(readFileSync(ctx.paths.codexConfig, 'utf8')) as Record<string, unknown>;
}

function servers(ctx: TestCtx): Record<string, Record<string, unknown>> {
  return codex(ctx)['mcp_servers'] as Record<string, Record<string, unknown>>;
}

describe('connectors', () => {
  test('the catalogue has Axiom and PostHog, every entry on https', () => {
    expect(connectors.CATALOG['axiom']?.url).toBe('https://mcp.axiom.co/mcp');
    expect(connectors.CATALOG['posthog']?.url).toBe('https://mcp.posthog.com/mcp');
    expect(Object.values(connectors.CATALOG).every((c) => c.url.startsWith('https://'))).toBe(true);
  });

  test('shared and token servers render a Codex config Codex can read, keeping what else is there', async () => {
    const ctx = home();
    writeFileSync(ctx.paths.codexConfig, 'model = "gpt"\n\n[mcp_servers.playwright]\ncommand = "x"\n');
    await connectors.addShared(ctx, 'linear', connectors.CATALOG['linear']?.url ?? '');
    await connectors.registerToken(ctx, 'github', connectors.GITHUB_MCP, 'Bearer t0k', '@me');
    expect(codex(ctx)['model']).toBe('gpt');
    expect(servers(ctx)['playwright']?.['command']).toBe('x');
    expect(servers(ctx)['linear']?.['args']).toEqual(['https://mcp.linear.app/mcp']);
    expect(servers(ctx)['github']?.['http_headers']).toEqual({ Authorization: 'Bearer t0k' });
    expect(ctx.sh.ran).toContain(
      `claude mcp add-json github '${JSON.stringify({ type: 'http', url: connectors.GITHUB_MCP, headers: { Authorization: 'Bearer t0k' } })}' -s user`,
    );
  });

  test('the block is replaced, not repeated', async () => {
    const ctx = home();
    await connectors.addShared(ctx, 'sentry', connectors.CATALOG['sentry']?.url ?? '');
    await connectors.addShared(ctx, 'notion', connectors.CATALOG['notion']?.url ?? '');
    await connectors.unregister(ctx, 'sentry');
    const text = readFileSync(ctx.paths.codexConfig, 'utf8');
    expect(text.split('# BEGIN agent-connections')).toHaveLength(2);
    expect(text).toContain('mcp_servers.notion');
    expect(text).not.toContain('mcp_servers.sentry');
  });

  test("the catalogue comes first, then the owner's own", async () => {
    const ctx = home();
    await connectors.addShared(ctx, 'myserver', 'https://mcp.example.com/mcp');
    const listed = connectors.servers(ctx);
    expect(Object.keys(listed).slice(0, Object.keys(connectors.CATALOG).length)).toEqual(
      Object.keys(connectors.CATALOG),
    );
    expect(listed['myserver']).toEqual({
      name: 'myserver',
      url: 'https://mcp.example.com/mcp',
      what: 'mcp.example.com',
      added: true,
    });
    expect(listed['linear']?.added).toBe(false);
  });

  test.each([
    ['Bad', 'https://x'],
    ['playwright', 'https://x'],
    ['linear', 'https://x'],
    ['code', 'https://mcp.example.com/mcp'],
    ['docket', 'https://mcp.example.com/mcp'],
    ['ok-name', 'http://insecure'],
  ])('adding %p at %p is refused', async (name, url) => {
    expect(await connectors.addCustom(home(), name, url)).not.toBe('');
  });

  test('signed in follows the shared token file, and removing drops it', async () => {
    const ctx = home();
    const url = connectors.CATALOG['axiom']?.url ?? '';
    await connectors.addShared(ctx, 'axiom', url);
    expect(connectors.signedIn(ctx, 'axiom')).toBe(false);
    const folder = join(ctx.paths.mcpAuth, 'mcp-remote-0.1');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, `${createHash('md5').update(url).digest('hex')}_tokens.json`), '{}');
    expect(connectors.signedIn(ctx, 'axiom')).toBe(true);
    await connectors.remove(ctx, 'axiom');
    expect(readdirSync(folder)).toEqual([]);
  });

  test("the sign-in link is the authorize address, not the auth server's", async () => {
    const ctx = home();
    await connectors.addShared(ctx, 'posthog', connectors.CATALOG['posthog']?.url ?? '');
    const link = 'https://oauth.posthog.com/oauth/authorize/?response_type=code&client_id=x';
    ctx.sessions.screens.set(
      'mcp-posthog',
      `Discovered authorization server: https://oauth.posthog.com\nPlease authorize this client by visiting:\n${link}`,
    );
    expect((await connectors.loginState(ctx, 'posthog')).url).toBe(link);
  });

  test("shared connectors made with npm's mcp-remote move to Bun's, once, keeping their sign-in", async () => {
    const ctx = home();
    connectors.save(ctx, {
      linear: { url: 'https://mcp.linear.app/mcp', shared: true },
      gh: { url: 'u', header: 'h' },
    });
    await connectors.migrate(ctx);
    expect(connectors.load(ctx)['linear']?.command).toBe(ctx.paths.mcpRemote);
    expect(ctx.paths.mcpRemote).toContain('/.bun/bin/mcp-remote');
    expect(ctx.sh.ran.some((c) => c.includes('mcp add-json linear') && c.includes(ctx.paths.mcpRemote))).toBe(true);
    expect(ctx.sh.ran.some((c) => c.includes('logout'))).toBe(false);
    ctx.sh.ran = [];
    await connectors.migrate(ctx);
    expect(ctx.sh.ran).toEqual([]);
  });

  test('connectors from before the shared sign-in are signed out and become shared', async () => {
    const ctx = home();
    connectors.save(ctx, { sentry: { url: 'https://mcp.sentry.dev/mcp', oauth: true } });
    await connectors.migrate(ctx);
    expect(ctx.sh.ran).toContain('claude mcp logout sentry');
    expect(connectors.load(ctx)['sentry']).toMatchObject({ shared: true, command: ctx.paths.mcpRemote });
  });

  test('the store keeps the tokens private and the JSON the Python app wrote', () => {
    const ctx = home();
    const store = { linear: { url: 'https://mcp.linear.app/mcp', header: 'Bearer é' } };
    connectors.save(ctx, store);
    expect(JSON.parse(readFileSync(ctx.paths.mcpStore, 'utf8'))).toEqual(store);
    expect(readFileSync(ctx.paths.mcpStore, 'utf8')).toBe(JSON.stringify(store, null, 1));
    expect(statSync(ctx.paths.mcpStore).mode & 0o777).toBe(0o600);
    expect(connectors.load(ctx)).toEqual(store);
  });
});
