// MCP connectors for Claude Code and Codex. OAuth servers run through mcp-remote, so both share one sign-in (its token
// in ~/.mcp-auth); token servers (GitHub's) are called over HTTP with the token as a header. From T3 0.1.14 T3 serves
// them to chats instead (t3mcp.ts): a connector T3 took over (`t3`) is no longer written into Claude Code or Codex.
import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import type { LoginState } from '@agentlab/contracts/accounts';
import type { Ctx } from './ctx.ts';
import { isRecord, readJsonLoose, readText, writeText } from './files.ts';
import { shQuote } from './shell.ts';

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
export const NAME = /^[a-z][a-z0-9-]{1,30}$/;
export const RESERVED = new Set(['playwright', 'github', 'code', 'docket', 'channels']); // code mode's, Docket's, the channels tools
export const LOCAL_CALLBACK = /^(https?:\/\/)?(localhost|127\.0\.0\.1):\d+\/\S+$/;
const URL_RE = /https:\/\/\S+/g;
const CODEX_BLOCK = /\n?# BEGIN agent-connections[\s\S]*?# END agent-connections\n?/g;

// shared: an OAuth server through mcp-remote; header: a token server's Authorization header; oauth: from before the
// shared sign-in (migrate() converts it); t3: T3 serves it to chats, so Claude Code and Codex don't get ours
export interface Stored {
  url: string;
  shared?: boolean;
  command?: string;
  header?: string;
  who?: string;
  oauth?: boolean;
  t3?: boolean;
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
    if (s['t3'] === true) kept.t3 = true;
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
    if (!s || s.t3) continue;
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

// A token server T3 took over gets the new header there (t3mcp.ts follows the store), not in Claude Code.
export async function registerToken(ctx: Ctx, name: string, url: string, header: string, who: string) {
  const store = load(ctx);
  const t3 = store[name]?.t3 === true;
  store[name] = { url, header, who, ...(t3 ? { t3 } : {}) };
  save(ctx, store);
  if (t3) return { ok: true, out: '' };
  return claudeAdd(ctx, name, { type: 'http', url, headers: { Authorization: header } });
}

// T3 serves it to chats now: ours leaves Claude Code and Codex, and stays for the background callers (background()).
export async function handOver(ctx: Ctx, name: string): Promise<void> {
  const store = load(ctx);
  const s = store[name];
  if (!s || s.t3) return;
  store[name] = { ...s, t3: true };
  save(ctx, store);
  await ctx.sh.run(`claude mcp remove ${name} -s user`);
}

export async function unregister(ctx: Ctx, name: string): Promise<void> {
  const store = load(ctx);
  delete store[name];
  save(ctx, store);
  await ctx.sh.run(`claude mcp remove ${name} -s user`);
}

export async function addShared(ctx: Ctx, name: string, url: string) {
  const store = load(ctx);
  const had = store[name];
  const t3 = had?.t3 === true && had.url === url;
  store[name] = { url, shared: true, command: ctx.paths.mcpRemote, ...(t3 ? { t3 } : {}) };
  save(ctx, store);
  if (t3) return { ok: true, out: '' };
  return claudeAdd(ctx, name, { type: 'stdio', command: ctx.paths.mcpRemote, args: [url] });
}

export async function tokenWorks(ctx: Ctx, url: string, header: string): Promise<boolean> {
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
      signal: AbortSignal.timeout(15_000),
    });
    await res.body?.cancel();
    return res.status === 200;
  } catch {
    return false;
  }
}

// mcp-remote keeps a server's sign-in as ~/.mcp-auth/mcp-remote-<version>/<md5 of its url>_*.
function tokenFiles(ctx: Ctx, url: string): string[] {
  const key = createHash('md5').update(url).digest('hex');
  const glob = new Bun.Glob(`mcp-remote-*/${key}_*`);
  try {
    return [...glob.scanSync({ cwd: ctx.paths.mcpAuth, onlyFiles: true })].map((f) => join(ctx.paths.mcpAuth, f));
  } catch {
    return [];
  }
}

export interface Spec {
  command: string[];
  env: Record<string, string>;
}

// How a caller outside T3's chats (code mode's pctx, the PR watch) reaches a connector: the one place that picks its
// credential, today mcp-remote with our sign-in, or a token server's header in `authVar`. 'not_signed_in' for an OAuth
// one never signed in here; undefined when it is no connector.
export function background(ctx: Ctx, name: string, authVar: string): Spec | 'not_signed_in' | undefined {
  const s = load(ctx)[name];
  if (!s) return undefined;
  if (s.shared) return signedIn(ctx, name) ? { command: [ctx.paths.mcpRemote, s.url], env: {} } : 'not_signed_in';
  if (s.header) {
    return {
      command: [ctx.paths.mcpRemote, s.url, '--header', `Authorization:\${${authVar}}`],
      env: { [authVar]: s.header },
    };
  }
  return undefined;
}

export function signedIn(ctx: Ctx, name: string): boolean {
  const s = load(ctx)[name];
  return s !== undefined && tokenFiles(ctx, s.url).some((f) => f.endsWith('_tokens.json'));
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
}

// The catalogue first, then the owner's own servers.
export function servers(ctx: Ctx): Record<string, Server> {
  const store = load(ctx);
  const out: Record<string, Server> = {};
  for (const [k, v] of Object.entries(CATALOG)) out[k] = { ...v, added: k in store };
  for (const [k, v] of Object.entries(store)) {
    if ((v.shared || v.oauth) && !Object.hasOwn(out, k)) {
      out[k] = { name: k, url: v.url, what: URL.canParse(v.url) ? new URL(v.url).host : '', added: true };
    }
  }
  return out;
}

// '' when it was added (its sign-in starts), else what is wrong.
export async function addCustom(ctx: Ctx, name: string, url: string): Promise<string> {
  if (!NAME.test(name) || RESERVED.has(name) || Object.hasOwn(CATALOG, name)) {
    return 'Name: 2-31 lowercase letters, digits or dashes, starting with a letter (not playwright, github, code, docket or channels).';
  }
  if (!/^https:\/\/\S+$/.test(url)) return 'The address must start with https://';
  const added = await addShared(ctx, name, url);
  if (!added.ok) return `Could not add ${name}: ${added.out.slice(0, 200)}`;
  await startLogin(ctx, name);
  return '';
}

// Connectors from before the shared sign-in become shared ones, and shared ones made with another mcp-remote (npm's,
// before Bun) are registered again; their sign-ins in ~/.mcp-auth stay.
export async function migrate(ctx: Ctx): Promise<void> {
  for (const [name, s] of Object.entries(load(ctx))) {
    if (s.oauth && !s.shared) {
      await ctx.sh.run(`claude mcp logout ${name}`);
      await ctx.sh.run(`codex mcp logout ${name}`);
      await addShared(ctx, name, s.url);
    } else if (s.shared && !s.t3 && s.command !== ctx.paths.mcpRemote) {
      await addShared(ctx, name, s.url);
    }
  }
}
