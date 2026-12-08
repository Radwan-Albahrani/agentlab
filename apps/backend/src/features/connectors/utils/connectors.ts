// MCP connectors for Claude Code and Codex. OAuth servers run through mcp-remote, so both share one sign-in (its token
// in ~/.mcp-auth); token servers (GitHub's) are called over HTTP with the token as a header.
import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import { BlockList, isIP } from 'node:net';
import { join } from 'node:path';
import type { LoginState } from '@agentlab/core/accounts';
import { CONNECTOR_NAME } from '@agentlab/core/local-rules';
import type { Ctx } from '../../../accounts/utils/ctx.ts';
import { readJsonLoose, readText } from '@agentlab/platform/files';
import { isRecord } from '@agentlab/platform/utils/json';
import { writeText } from '../../../accounts/utils/files.ts';
import { shQuote } from '../../../accounts/utils/shell.ts';

export const GITHUB_MCP = 'https://api.githubcopilot.com/mcp/';
export const CATALOG: Record<string, { name: string; url: string; what: string }> = {
  linear: { name: 'Linear', url: 'https://mcp.linear.app/mcp', what: 'Issues, projects, comments' },
  sentry: { name: 'Sentry', url: 'https://mcp.sentry.dev/mcp', what: 'Errors, issues, releases' },
  notion: { name: 'Notion', url: 'https://mcp.notion.com/mcp', what: 'Pages and databases' },
  atlassian: { name: 'Atlassian', url: 'https://mcp.atlassian.com/v1/mcp', what: 'Jira and Confluence' },
  vercel: { name: 'Vercel', url: 'https://mcp.vercel.com', what: 'Projects, deployments, logs' },
  axiom: { name: 'Axiom', url: 'https://mcp.axiom.co/mcp', what: 'Logs, traces, datasets (APL queries)' },
  posthog: {
    name: 'PostHog',
    url: 'https://mcp.posthog.com/mcp',
    what: 'Product analytics, flags, experiments (US or EU, by account)',
  },
};
export const NAME = CONNECTOR_NAME;
export const RESERVED = new Set(['playwright', 'github', 'code', 'docket', 'channels']); // code mode's, Docket's, the channels tools
export const LOCAL_CALLBACK = /^(https?:\/\/)?(localhost|127\.0\.0\.1):\d+\/\S+$/;
const URL_RE = /https:\/\/\S+/g;
const CODEX_BLOCK = /\n?# BEGIN agent-connections[\s\S]*?# END agent-connections\n?/g;

// shared: an OAuth server through mcp-remote; header: a token server's Authorization header; oauth: from before the
// shared sign-in (migrate() converts it)
export interface Stored {
  url: string;
  shared?: boolean;
  command?: string;
  header?: string;
  who?: string;
  oauth?: boolean;
}

export type Store = Record<string, Stored>;

export function load(ctx: Ctx): Store {
  const got = readJsonLoose(ctx.paths.mcpStore);
  const out: Store = {};
  if (!isRecord(got)) return out;
  for (const [name, s] of Object.entries(got)) {
    if (!isRecord(s) || typeof s['url'] !== 'string') continue;
    const kept: Stored = { url: s['url'] };
    if (s['shared'] === true) kept.shared = true;
    if (typeof s['command'] === 'string') kept.command = s['command'];
    if (typeof s['header'] === 'string') kept.header = s['header'];
    if (typeof s['who'] === 'string') kept.who = s['who'];
    if (s['oauth'] === true) kept.oauth = true;
    out[name] = kept;
  }
  return out;
}

export function save(ctx: Ctx, store: Store): void {
  writeText(ctx.paths.mcpStore, JSON.stringify(store, null, 1), 0o600); // it holds the connectors' tokens
  writeCodexBlock(ctx, store);
}

export function writeCodexBlock(ctx: Ctx, store: Store): void {
  const text = (readText(ctx.paths.codexConfig) ?? '').replace(CODEX_BLOCK, '\n');
  const block = ['# BEGIN agent-connections (managed by the Accounts page; edits are overwritten)'];
  for (const name of Object.keys(store).sort()) {
    const s = store[name];
    if (!s) continue;
    block.push(`[mcp_servers.${name}]`);
    if (s.shared) {
      block.push(
        `command = ${JSON.stringify(ctx.paths.mcpRemote)}`,
        `args = ${JSON.stringify([s.url])}`,
        'startup_timeout_sec = 60',
      );
    } else {
      block.push(
        `url = ${JSON.stringify(s.url)}`,
        `http_headers = { "Authorization" = ${JSON.stringify(s.header ?? '')} }`,
      );
    }
    block.push('');
  }
  block.push('# END agent-connections');
  writeText(ctx.paths.codexConfig, `${text.trimEnd()}\n\n${block.join('\n')}\n`);
}

async function claudeAdd(ctx: Ctx, name: string, cfg: unknown): Promise<{ ok: boolean; out: string }> {
  await ctx.sh.run(`claude mcp remove ${name} -s user`);
  const r = await ctx.sh.run(`claude mcp add-json ${name} ${shQuote(JSON.stringify(cfg))} -s user`);
  return { ok: r.code === 0, out: r.out };
}

export function registerToken(ctx: Ctx, name: string, url: string, header: string, who: string) {
  const store = load(ctx);
  store[name] = { url, header, who };
  save(ctx, store);
  return claudeAdd(ctx, name, { type: 'http', url, headers: { Authorization: header } });
}

export async function unregister(ctx: Ctx, name: string): Promise<void> {
  const store = load(ctx);
  delete store[name];
  save(ctx, store);
  await ctx.sh.run(`claude mcp remove ${name} -s user`);
}

export function addShared(ctx: Ctx, name: string, url: string) {
  const store = load(ctx);
  store[name] = { url, shared: true, command: ctx.paths.mcpRemote };
  save(ctx, store);
  return claudeAdd(ctx, name, { type: 'stdio', command: ctx.paths.mcpRemote, args: [url] });
}

// ok: it answered the MCP handshake; refused: it turned the token down; offline: nothing answered as an MCP server
// (the computer is off, the tunnel stopped, or the address is wrong).
export type Reach = 'ok' | 'refused' | 'offline';

export async function tokenWorks(ctx: Ctx, url: string, header: string): Promise<boolean> {
  return (await reach(ctx, url, header)) === 'ok';
}

export async function reach(ctx: Ctx, url: string, header: string, ms = 15_000): Promise<Reach> {
  const body = {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'accounts-check', version: '1' } },
  };
  try {
    const res = await ctx.fetch(url, {
      method: 'POST',
      headers: {
        Authorization: header,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(ms),
    });
    await res.body?.cancel();
    if (res.status === 200) return 'ok';
    return res.status === 401 || res.status === 403 ? 'refused' : 'offline';
  } catch {
    return 'offline';
  }
}

// mcp-remote keeps a server's sign-in as ~/.mcp-auth/mcp-remote-<version>/<md5 of its url>_*.
export function tokenFiles(ctx: Ctx, url: string): string[] {
  const key = createHash('md5').update(url).digest('hex');
  const glob = new Bun.Glob(`mcp-remote-*/${key}_*`);
  try {
    return [...glob.scanSync({ cwd: ctx.paths.mcpAuth, onlyFiles: true })].map((f) => join(ctx.paths.mcpAuth, f));
  } catch {
    return [];
  }
}

export function signedIn(ctx: Ctx, name: string): boolean {
  const s = load(ctx)[name];
  return s !== undefined && tokenFiles(ctx, s.url).some((f) => f.endsWith('_tokens.json'));
}

// Set up to be used: an OAuth one signed in, or the owner's own token one (GitHub's counts as a sign-in of its own).
export function connected(ctx: Ctx, name: string): boolean {
  const s = load(ctx)[name];
  return s !== undefined && ((Boolean(s.header) && name !== 'github') || signedIn(ctx, name));
}

export function flowOf(name: string): string {
  return `mcp-${name}`;
}

export async function startLogin(ctx: Ctx, name: string): Promise<void> {
  const url = load(ctx)[name]?.url ?? '';
  await ctx.logins.start(flowOf(name), `BROWSER=true ${ctx.paths.mcpRemoteClient} ${shQuote(url)}`);
}

export async function loginState(ctx: Ctx, name: string): Promise<LoginState> {
  const flow = flowOf(name);
  const active = await ctx.logins.sessions.active(flow);
  const screen = active ? await ctx.logins.sessions.screen(flow) : '';
  const found = [...screen.matchAll(URL_RE)].map((m) => m[0].replace(/[.,)]+$/, ''));
  // the sign-in link itself, not the auth server mcp-remote names first (https://oauth.posthog.com is empty)
  const links = found.filter((u) => u.includes('response_type='));
  const urls = links.length ? links : found.filter((u) => u.includes('authorize') || u.includes('oauth'));
  const ok = signedIn(ctx, name) && Boolean(screen);
  const finished = ok || screen.includes('[login finished]');
  if (finished) ctx.logins.finished(flow);
  return { active, url: urls[0] ?? '', finished, ok, screen: screen.slice(-3000) };
}

export async function remove(ctx: Ctx, name: string): Promise<void> {
  await ctx.logins.stop(flowOf(name));
  const s = load(ctx)[name];
  for (const f of s ? tokenFiles(ctx, s.url) : []) rmSync(f, { force: true });
  await unregister(ctx, name);
}

export interface Server {
  name: string;
  url?: string;
  what: string;
  added: boolean;
  token?: boolean; // the owner's own server, called with the token they gave (no sign-in)
}

// The catalogue first, then the owner's own servers: OAuth ones and token ones (GitHub's has a row of its own).
export function servers(ctx: Ctx): Record<string, Server> {
  const store = load(ctx);
  const out: Record<string, Server> = {};
  for (const [k, v] of Object.entries(CATALOG)) out[k] = { ...v, added: k in store };
  for (const [k, v] of Object.entries(store)) {
    if (Object.hasOwn(out, k)) continue;
    const what = URL.canParse(v.url) ? new URL(v.url).host : '';
    if (v.shared || v.oauth) out[k] = { name: k, url: v.url, what, added: true };
    else if (v.header && k !== 'github') out[k] = { name: k, url: v.url, what, added: true, token: true };
  }
  return out;
}

// Networks only the agent's host and its neighbours reach (a LAN, a VPN, a tailnet): plain http is allowed there.
const PRIVATE = new BlockList();
for (const [net, bits] of [
  ['10.0.0.0', 8],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['100.64.0.0', 10],
] as const) {
  PRIVATE.addSubnet(net, bits, 'ipv4');
}
PRIVATE.addSubnet('fc00::', 7, 'ipv6');

// https anywhere; plain http only to a private address (written as one, so no name can point it elsewhere).
export function addressAllowed(url: string): boolean {
  if (!URL.canParse(url) || /\s/.test(url)) return false;
  const u = new URL(url);
  if (u.protocol === 'https:') return u.hostname !== '';
  if (u.protocol !== 'http:') return false;
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const family = isIP(host);
  return family !== 0 && PRIVATE.check(host, family === 4 ? 'ipv4' : 'ipv6');
}

// The token as pasted: its Bearer prefix is optional; it must fit in a header.
function tokenOf(raw: string): string {
  return raw.replace(/^bearer\s+/i, '').trim();
}

// '' when it was added (an OAuth one's sign-in starts; a token one answered with it), else what is wrong.
export async function addCustom(ctx: Ctx, name: string, url: string, rawToken = ''): Promise<string> {
  if (!NAME.test(name) || RESERVED.has(name) || Object.hasOwn(CATALOG, name)) {
    return 'Name: 2-31 lowercase letters, digits or dashes, starting with a letter (not playwright, github, code, docket or channels).';
  }
  if (!addressAllowed(url)) {
    return 'The address must start with https://, or http:// with a private address (10.x, 172.16-31.x, 192.168.x, 100.64-127.x).';
  }
  const token = tokenOf(rawToken);
  if (!token) {
    const added = await addShared(ctx, name, url);
    if (!added.ok) return `Could not add ${name}: ${added.out.slice(0, 200)}`;
    await startLogin(ctx, name);
    return '';
  }
  if (!/^[!-~]{1,4096}$/.test(token)) return 'The token is one line of letters, digits and symbols, with no spaces.';
  const header = `Bearer ${token}`;
  const answer = await reach(ctx, url, header);
  if (answer === 'refused') return 'The server turned the token down: copy it again from your computer.';
  if (answer === 'offline') {
    return 'Nothing answers at that address: check that the server and the way you reach it are running, and the address ends in /mcp.';
  }
  const added = await registerToken(ctx, name, url, header, '');
  if (added.ok) return '';
  await unregister(ctx, name);
  return `Could not add ${name}: ${added.out.replaceAll(token, '…').slice(0, 200)}`;
}

// Connectors from before the shared sign-in become shared ones, and shared ones made with another mcp-remote (npm's,
// before Bun) are registered again; their sign-ins in ~/.mcp-auth stay.
export async function migrate(ctx: Ctx): Promise<void> {
  for (const [name, s] of Object.entries(load(ctx))) {
    if (s.oauth && !s.shared) {
      await ctx.sh.run(`claude mcp logout ${name}`);
      await ctx.sh.run(`codex mcp logout ${name}`);
      await addShared(ctx, name, s.url);
    } else if (s.shared && s.command !== ctx.paths.mcpRemote) {
      await addShared(ctx, name, s.url);
    }
  }
}
