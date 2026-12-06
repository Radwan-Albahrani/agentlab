import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import * as codeindex from './codeindex.ts';
import * as codemode from './codemode.ts';
import * as page from './page.ts';
import { SignIns } from './signin.ts';
import { dig, testCtx, type TestCtx } from './testing.ts';

afterEach(() => {
  codeindex.forgetVersions();
});

function home(): TestCtx {
  const ctx = testCtx();
  mkdirSync(dirname(ctx.paths.codexConfig), { recursive: true });
  return ctx;
}

function codex(ctx: TestCtx): unknown {
  return Bun.TOML.parse(readFileSync(ctx.paths.codexConfig, 'utf8'));
}

// The server Claude Code was given, from its `claude mcp add-json repowise '<json>' -s user`.
function claudeServer(ctx: TestCtx): unknown {
  const added = ctx.sh.ran.find((c) => c.startsWith('claude mcp add-json repowise '));
  return added ? JSON.parse(/'(.*)'/.exec(added)?.[1] ?? '') : undefined;
}

const OFFLINE = {
  REPOWISE_TELEMETRY_DISABLED: '1',
  DO_NOT_TRACK: '1',
  REPOWISE_OFFLINE: '1',
  REPOWISE_SKIP_EDITOR_SETUP: '1',
};

describe('the code index switch', () => {
  test('is on by default, and every agent gets the server at start', async () => {
    const ctx = home();
    writeFileSync(ctx.paths.codexConfig, 'model = "gpt"\n');
    expect(codeindex.on(ctx)).toBe(true);
    await codeindex.follow(ctx);
    const args = ['mcp', '--tools', 'search_codebase,get_context,get_symbol'];
    expect(claudeServer(ctx)).toEqual({ type: 'stdio', command: ctx.env.repowise, args, env: OFFLINE });
    expect(dig(codex(ctx), 'mcp_servers', 'repowise')).toEqual({
      command: ctx.env.repowise,
      args,
      env: OFFLINE,
      startup_timeout_sec: 30,
    });
    expect(dig(codex(ctx), 'model')).toBe('gpt');
  });

  test("the page's switch turns it off: both servers go, the notes are rewritten, other settings stay", async () => {
    const ctx = home();
    await codemode.turn(ctx, true);
    await codeindex.follow(ctx);
    ctx.sh.ran = [];
    expect(await page.act(ctx, new SignIns(ctx), { action: 'code-index', on: false })).toBe('');
    expect(codeindex.on(ctx)).toBe(false);
    expect(codemode.on(ctx)).toBe(true);
    expect(dig(codex(ctx), 'mcp_servers', 'repowise')).toBeUndefined();
    expect(dig(codex(ctx), 'mcp_servers', 'code')).toBeDefined();
    expect(ctx.sh.ran).toContain('claude mcp remove repowise -s user');
    expect(claudeServer(ctx)).toBeUndefined();
    expect(ctx.sh.ran.some((c) => c.startsWith('agent-config notes '))).toBe(true);
    // and it stays off across restarts
    await codeindex.follow(ctx);
    expect(claudeServer(ctx)).toBeUndefined();
  });

  test('turning it on again registers it once, however often', async () => {
    const ctx = home();
    await codeindex.turn(ctx, false);
    await codeindex.turn(ctx, true);
    await codeindex.turn(ctx, true);
    await codeindex.follow(ctx);
    expect(readFileSync(ctx.paths.codexConfig, 'utf8').split('[mcp_servers.repowise]')).toHaveLength(2);
    expect(codeindex.on(ctx)).toBe(true);
  });

  test('a table `codex mcp` left without our markers is replaced, not doubled', async () => {
    const ctx = home();
    writeFileSync(
      ctx.paths.codexConfig,
      '[mcp_servers.repowise]\ncommand = "old"\n\n[mcp_servers.linear]\nurl = "x"\n',
    );
    await codeindex.follow(ctx);
    expect(dig(codex(ctx), 'mcp_servers', 'repowise', 'command')).toBe(ctx.env.repowise);
    expect(dig(codex(ctx), 'mcp_servers', 'linear', 'url')).toBe('x');
  });

  test('Claude Code refusing the server is said', async () => {
    const ctx = home();
    ctx.sh.replies.set('claude mcp add-json', { code: 1, out: 'no' });
    expect(await codeindex.turn(ctx, true)).toContain('Claude Code did not take the code index');
  });

  test('the page shows the switch with its line', async () => {
    const ctx = home();
    expect((await page.page(ctx, new SignIns(ctx))).codeIndex).toEqual({
      on: true,
      detail: 'Your T3 projects’ repositories get indexed in the background.',
      notIndexed: [],
    });
    await codeindex.turn(ctx, false);
    expect((await page.page(ctx, new SignIns(ctx))).codeIndex.on).toBe(false);
  });

  test('a missing repowise is never registered, and one left from before is removed', async () => {
    const ctx = home();
    await codeindex.follow(ctx);
    expect(dig(codex(ctx), 'mcp_servers', 'repowise')).toBeDefined();
    ctx.env.repowise = `${ctx.env.home}/not-installed/repowise`;
    ctx.sh.ran = [];
    expect(await codeindex.register(ctx, true)).toContain('repowise is not installed');
    expect(dig(codex(ctx), 'mcp_servers', 'repowise')).toBeUndefined();
    expect(ctx.sh.ran).toEqual(['claude mcp remove repowise -s user']);
    const shown = (await page.page(ctx, new SignIns(ctx))).codeIndex;
    expect(shown.detail).toBe('Indexing is paused');
    expect(shown.paused).toStartWith('Repowise is not installed at ');
  });

  test('a repowise that does not start is never registered either, and is once it starts', async () => {
    const ctx = home();
    let works = false;
    ctx.sh.answer = (argv) =>
      argv[1] === '--version'
        ? works
          ? { code: 0, stdout: 'repowise, version 0.62.0\n', stderr: '' }
          : { code: 1, stdout: '', stderr: 'ModuleNotFoundError' }
        : undefined;
    const check = codeindex.followInstalled(ctx);
    await check();
    expect(await codeindex.register(ctx, true)).toContain('does not start');
    expect(claudeServer(ctx)).toBeUndefined();
    works = true;
    writeFileSync(ctx.env.repowise, '#!/bin/sh\necho "repowise, version 0.62.0"\n'); // the reinstall
    expect(await codeindex.version(ctx)).toBe('0.62.0');
    await check();
    expect(dig(claudeServer(ctx), 'command')).toBe(ctx.env.repowise);
  });

  test('installed after the app started (the host agent), the server is registered on the next check', async () => {
    const ctx = home();
    ctx.env.repowise = `${ctx.env.home}/later/repowise`;
    await codeindex.follow(ctx);
    const check = codeindex.followInstalled(ctx);
    await check();
    expect(claudeServer(ctx)).toBeUndefined();
    mkdirSync(dirname(ctx.env.repowise), { recursive: true });
    writeFileSync(ctx.env.repowise, '');
    await check();
    expect(dig(claudeServer(ctx), 'command')).toBe(ctx.env.repowise);
    expect(dig(codex(ctx), 'mcp_servers', 'repowise', 'command')).toBe(ctx.env.repowise);
    ctx.sh.ran = [];
    await check(); // nothing changed: nothing run
    expect(ctx.sh.ran).toEqual([]);
  });
});
