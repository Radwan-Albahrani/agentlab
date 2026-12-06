import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import * as codeservice from './codeservice.ts';
import * as codemode from './codemode.ts';
import * as connectors from './connectors.ts';
import * as page from './page.ts';
import { SignIns } from './signin.ts';
import * as t3 from './t3.ts';
import * as t3mcp from './t3mcp.ts';
import { dig, fakeT3Mcp, t3Sessions, testCtx, type FakeMcp, type TestCtx } from './testing.ts';

const LINEAR = connectors.CATALOG['linear']?.url ?? '';
const NOTION = connectors.CATALOG['notion']?.url ?? '';
let t3Fake: FakeMcp | undefined;

afterEach(() => {
  t3Fake?.stop();
  t3Fake = undefined;
});

// An agent whose T3 runs `version`, with T3's settings file as `settings`.
function home(version = '0.1.14', settings: Record<string, unknown> = {}): TestCtx {
  const ctx = testCtx();
  mkdirSync(dirname(ctx.paths.codexConfig), { recursive: true });
  mkdirSync(dirname(ctx.paths.t3Settings), { recursive: true });
  writeFileSync(join(dirname(ctx.paths.t3Settings), 'server-runtime.json'), JSON.stringify({ serverVersion: version }));
  writeFileSync(ctx.paths.t3Settings, JSON.stringify(settings));
  return ctx;
}

function signIn(ctx: TestCtx, url: string): void {
  const folder = join(ctx.paths.mcpAuth, 'mcp-remote-0.1');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, `${createHash('md5').update(url).digest('hex')}_tokens.json`), '{}');
}

// T3 over its RPC: settings updates are applied to the settings file, and the gateway reports `signIns`.
function fakeT3(ctx: TestCtx, signIns: Record<string, string>): FakeMcp {
  const fake = fakeT3Mcp({
    'server.updateSettings': (payload) => {
      const settings = JSON.parse(readFileSync(ctx.paths.t3Settings, 'utf8')) as Record<string, unknown>;
      const patch = payload['patch'] as Record<string, unknown>;
      const servers = { ...(settings['mcpServers'] as Record<string, unknown> | undefined) };
      for (const [k, v] of Object.entries((patch['mcpServers'] ?? {}) as Record<string, unknown>)) {
        if (v === null) delete servers[k];
        else servers[k] = v;
      }
      const next = { ...settings, ...patch, mcpServers: servers };
      writeFileSync(ctx.paths.t3Settings, JSON.stringify(next));
      return next;
    },
    'mcpGateway.servers': () => ({
      enabled: true,
      servers: Object.entries(signIns).map(([name, signIn]) => ({ name, summary: '', signIn })),
    }),
  });
  ctx.env.t3Mcp = fake.url;
  t3Sessions(ctx.sh);
  t3Fake = fake;
  return fake;
}

function codexServers(ctx: TestCtx): Record<string, unknown> {
  const parsed = Bun.TOML.parse(readFileSync(ctx.paths.codexConfig, 'utf8'));
  return (dig(parsed, 'mcp_servers') ?? {}) as Record<string, unknown>;
}

describe('T3 MCP servers', () => {
  test('only from T3 0.1.14', () => {
    expect(t3mcp.ready(home('0.1.13'))).toBe(false);
    expect(t3mcp.ready(home('0.1.14'))).toBe(true);
    expect(t3mcp.ready(home('0.2.0'))).toBe(true);
    expect(t3mcp.ready(home(''))).toBe(false);
    expect(t3.atLeast('1.0.0-nightly.3', [0, 1, 14])).toBe(true);
  });

  test('the first plan turns the gateway on and adds every connector once: on when signed in here, GitHub as a secret', () => {
    const store: connectors.Store = {
      linear: { url: LINEAR, shared: true },
      stripe: { url: 'https://mcp.stripe.com', shared: true },
      github: { url: connectors.GITHUB_MCP, header: 'Bearer gho_1' },
    };
    const first = t3mcp.plan({
      settings: { mcpServers: { notion: { enabled: true, transport: { type: 'http', url: 'https://mine' } } } },
      store,
      signedIn: (n) => n === 'linear',
      codeMode: true,
      state: t3mcp.readState(home()),
    });
    expect(first.patch['mcpGatewayEnabled']).toBe(true);
    const servers = first.patch['mcpServers'] as Record<string, Record<string, unknown>>;
    expect(servers['linear']).toEqual({ enabled: true, transport: { type: 'http', url: LINEAR, headers: [] } });
    expect(servers['sentry']?.['enabled']).toBe(false);
    expect(servers['stripe']?.['enabled']).toBe(false);
    expect(servers['notion']).toBeUndefined(); // the owner's own stays
    expect(servers['code']).toEqual({ enabled: true, transport: { type: 'http', url: codeservice.URL, headers: [] } });
    expect(dig(servers['github'], 'transport', 'headers')).toEqual([
      { name: 'Authorization', value: 'Bearer gho_1', sensitive: true },
    ]);
    const again = t3mcp.plan({ settings: {}, store, signedIn: () => true, codeMode: false, state: first.next });
    expect(again.patch).toEqual({}); // what the owner then changes or removes in T3 stays
  });

  test("a new GitHub token reaches T3 as it is switched there; signing out removes ours, never the owner's own", () => {
    const store: connectors.Store = { github: { url: connectors.GITHUB_MCP, header: 'Bearer old' } };
    const base = { signedIn: () => false, codeMode: false };
    const first = t3mcp.plan({ ...base, settings: {}, store, state: t3mcp.readState(home()) });
    const off = { mcpServers: { github: { enabled: false, transport: { type: 'http', url: connectors.GITHUB_MCP } } } };
    const rotated = t3mcp.plan({
      ...base,
      settings: off,
      store: { github: { url: connectors.GITHUB_MCP, header: 'Bearer new' } },
      state: first.next,
    });
    expect(dig(rotated.patch, 'mcpServers', 'github', 'enabled')).toBe(false);
    expect(dig(rotated.patch, 'mcpServers', 'github', 'transport', 'headers', 0, 'value')).toBe('Bearer new');
    const out = t3mcp.plan({ ...base, settings: off, store: {}, state: rotated.next });
    expect(out.patch).toEqual({ mcpServers: { github: null } });
    const owners = t3mcp.plan({ ...base, settings: off, store, state: { ...first.next, github: '' } });
    expect(owners.patch).toEqual({});
  });

  test('code mode is on wherever T3 gives chats the code server', () => {
    const http = { type: 'http', url: codeservice.URL };
    expect(t3mcp.codeOn({})).toBe(false);
    expect(t3mcp.codeOn({ mcpServers: { code: { url: codeservice.URL } } })).toBe(true);
    expect(t3mcp.codeOn({ mcpServers: { code: { enabled: false, transport: http } } })).toBe(false);
    const project = { projectSettingsOverrides: { p1: { mcpServers: { code: { enabled: true } } } } };
    expect(t3mcp.codeOn({ mcpServers: { code: { enabled: false, transport: http } }, ...project })).toBe(true);
  });

  test('sync: T3 gets the servers, and ours leave Claude Code and Codex only once T3 serves them', async () => {
    const ctx = home();
    await connectors.addShared(ctx, 'linear', LINEAR);
    await connectors.addShared(ctx, 'notion', NOTION);
    await connectors.registerToken(ctx, 'github', connectors.GITHUB_MCP, 'Bearer gho_1', 'sara');
    signIn(ctx, LINEAR);
    signIn(ctx, NOTION);
    await codemode.turn(ctx, true);
    const fake = fakeT3(ctx, { linear: 'signed-in', notion: 'signed-out', github: 'no-sign-in' });
    ctx.sh.ran = [];
    await t3mcp.sync(ctx);
    const settings = JSON.parse(readFileSync(ctx.paths.t3Settings, 'utf8')) as Record<string, unknown>;
    expect(settings['mcpGatewayEnabled']).toBe(true);
    expect(dig(settings, 'mcpServers', 'notion', 'enabled')).toBe(true);
    expect(dig(settings, 'mcpServers', 'code', 'enabled')).toBe(true);
    expect(Object.keys(codexServers(ctx)).sort()).toEqual(['notion']); // notion waits for its T3 sign-in
    expect(ctx.sh.ran).toContain('claude mcp remove linear -s user');
    expect(ctx.sh.ran).toContain('claude mcp remove github -s user');
    expect(ctx.sh.ran).toContain('claude mcp remove code -s user');
    expect(ctx.sh.ran).not.toContain('claude mcp remove notion -s user');
    expect(connectors.load(ctx)['linear']?.t3).toBe(true);
    // the background callers keep their way in
    expect(connectors.background(ctx, 'linear', 'X')).toEqual({ command: [ctx.paths.mcpRemote, LINEAR], env: {} });
    const scopes = ctx.sh.execs
      .find((e) => e.argv[3] === 'issue')
      ?.argv.filter((_, i, all) => all[i - 1] === '--scope');
    expect(scopes).toEqual(['settings:write', 'providers:manage', 'orchestration:read']);
    expect(fake.calls.map((c) => c.tool)).toEqual(['server.updateSettings', 'mcpGateway.servers']);
    // a restart keeps the hand-over: migrate and a new token leave them out of Claude Code
    ctx.sh.ran = [];
    await connectors.migrate(ctx);
    await connectors.registerToken(ctx, 'github', connectors.GITHUB_MCP, 'Bearer gho_2', 'sara');
    expect(ctx.sh.ran.filter((c) => c.startsWith('claude mcp add-json'))).toEqual([]);
  });

  test('the page shows T3’s servers and its code switch sets T3’s code server', async () => {
    const ctx = home();
    const fake = fakeT3(ctx, { linear: 'signed-in', sentry: 'signed-out' });
    await t3mcp.sync(ctx);
    const shown = await page.page(ctx, new SignIns(ctx));
    expect(shown.t3Mcp?.servers.map((s) => [s.title, s.signIn])).toEqual([
      ['Linear', 'signed-in'],
      ['Sentry', 'signed-out'],
    ]);
    expect(await page.act(ctx, new SignIns(ctx), { action: 'mcp-add', p: 'linear' })).toContain('T3');
    fake.calls.length = 0;
    expect(await page.act(ctx, new SignIns(ctx), { action: 'code-mode', on: true })).toBe('');
    expect(dig(fake.calls[0]?.arguments, 'patch', 'mcpServers', 'code', 'enabled')).toBe(true);
    expect(codemode.on(ctx)).toBe(true);
  });

  test('code mode follows T3’s switch once T3 has the code server', async () => {
    const ctx = home();
    fakeT3(ctx, {});
    await t3mcp.followCode(ctx); // not in T3 yet: nothing changes
    expect(codemode.on(ctx)).toBe(false);
    await t3mcp.sync(ctx);
    const settings = JSON.parse(readFileSync(ctx.paths.t3Settings, 'utf8')) as Record<string, unknown>;
    writeFileSync(
      ctx.paths.t3Settings,
      JSON.stringify({
        ...settings,
        mcpServers: { code: { enabled: true, transport: { type: 'http', url: codeservice.URL } } },
      }),
    );
    await t3mcp.followCode(ctx);
    expect(codemode.on(ctx)).toBe(true);
    expect(ctx.sh.ran.some((c) => c.startsWith('agent-config notes '))).toBe(true);
  });

  test('before T3 0.1.14 the page keeps the connectors as they were', async () => {
    const ctx = home('0.1.13');
    const shown = await page.page(ctx, new SignIns(ctx));
    expect(shown.t3Mcp).toBeUndefined();
    expect(await page.act(ctx, new SignIns(ctx), { action: 'mcp-add', p: 'linear' })).toBe('');
  });
});
