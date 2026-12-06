// T3's own MCP servers (Settings → Tools) and its Labs MCP gateway, from T3 0.1.14 on; an older T3 keeps our
// connectors as they were. T3 signs OAuth servers in itself and serves them to its chats. Accounts:
// - turns the gateway on, once (turning it off in T3 stays off);
// - adds each catalogue and custom connector to T3 once: switched on when it is signed in here, off otherwise, so no
//   chat asks to sign in to a server nobody uses; GitHub with its header as a T3 secret, kept in step with gh's token;
// - adds code mode's pctx as T3's `code` server, so code mode is switched in T3, and follows that switch;
// - hands each connector over (ours leaves Claude Code and Codex) once T3 serves it: signed in to T3, or for GitHub
//   once T3 has it. One server name, so a chat never has two copies; ours stays for the background callers.
import { createHash } from 'node:crypto';
import * as codemode from './codemode.ts';
import * as codeservice from './codeservice.ts';
import * as connectors from './connectors.ts';
import type { Ctx } from './ctx.ts';
import { isRecord, readJsonLoose, str, writeText } from './files.ts';
import * as t3 from './t3.ts';

export const GATEWAY_FROM = [0, 1, 14];
const SCOPES = ['settings:write', 'providers:manage', 'orchestration:read'];
const TICK_MS = 10_000; // how often the settings file is looked at (code mode follows it)
const STATUS_S = 300; // how old T3's sign-in states may get once every connector is handed over
const CODE = 'code';

type Json = Record<string, unknown>;

// One server as T3's gateway sees it: signIn is signed-in, signed-out, no-sign-in or unreachable; off when it is
// switched off in T3.
export interface Seen {
  name: string;
  signIn: string;
  off: boolean;
}

export interface State {
  gateway: boolean; // we turned the gateway on, once
  added: string[]; // the servers we added to T3, once each (what the owner changes there afterwards stays)
  github: string; // sha256 of the GitHub header T3 has from us, '' when none
  codeMoved: boolean; // our own `code` registration left Claude Code and Codex
  servers: Seen[]; // as T3 last said
  at: number; // epoch s of that
}

const EMPTY: State = { gateway: false, added: [], github: '', codeMoved: false, servers: [], at: 0 };

export function ready(ctx: Ctx): boolean {
  return t3.atLeast(t3.serverVersion(ctx.paths.t3Home), GATEWAY_FROM);
}

export function readState(ctx: Ctx): State {
  const got = readJsonLoose(ctx.paths.t3Mcp);
  if (!isRecord(got)) return { ...EMPTY };
  const servers = Array.isArray(got['servers']) ? got['servers'].filter(isRecord) : [];
  return {
    gateway: got['gateway'] === true,
    added: Array.isArray(got['added']) ? got['added'].map(str).filter(Boolean) : [],
    github: str(got['github']),
    codeMoved: got['codeMoved'] === true,
    servers: servers.map((s) => ({ name: str(s['name']), signIn: str(s['signIn']), off: s['off'] === true })),
    at: typeof got['at'] === 'number' ? got['at'] : 0,
  };
}

// The server as T3 last said, from T3 0.1.14 (undefined before, or when T3 has no such server).
export function seen(ctx: Ctx, name: string): Seen | undefined {
  return ready(ctx) ? readState(ctx).servers.find((s) => s.name === name) : undefined;
}

function writeState(ctx: Ctx, state: State): void {
  writeText(ctx.paths.t3Mcp, JSON.stringify(state, null, 1), 0o600);
}

function http(url: string, enabled: boolean, headers: Json[] = []): Json {
  return { enabled, transport: { type: 'http', url, headers } };
}

// T3's environment servers as its settings file has them.
function serversOf(settings: Json): Json {
  return isRecord(settings['mcpServers']) ? settings['mcpServers'] : {};
}

// Whether a server in T3's settings is switched on: the full form's `enabled` (default on), a bare snippet on.
function enabledOf(entry: unknown): boolean {
  return !(isRecord(entry) && entry['enabled'] === false);
}

// Whether T3 gives chats the `code` server anywhere: on for the environment, or on in a project's overrides.
export function codeOn(settings: Json): boolean {
  const servers = serversOf(settings);
  if (CODE in servers && enabledOf(servers[CODE])) return true;
  const projects = isRecord(settings['projectSettingsOverrides']) ? settings['projectSettingsOverrides'] : {};
  return Object.values(projects).some((p) => {
    const own = isRecord(p) && isRecord(p['mcpServers']) ? p['mcpServers'][CODE] : undefined;
    return own !== undefined && enabledOf(own);
  });
}

function sha(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export interface PlanInput {
  settings: Json; // T3's settings file
  store: connectors.Store;
  signedIn: (name: string) => boolean; // signed in here (mcp-remote)
  codeMode: boolean; // our code mode setting, before T3 had the switch
  state: State;
}

// What to send T3 (a settings patch, {} when nothing) and the state once T3 took it.
export function plan(i: PlanInput): { patch: Json; next: State } {
  const current = serversOf(i.settings);
  const next: State = { ...i.state, added: [...i.state.added] };
  const patch: Json = {};
  const servers: Record<string, Json | null> = {};
  if (!next.gateway) {
    if (i.settings['mcpGatewayEnabled'] !== true) patch['mcpGatewayEnabled'] = true;
    next.gateway = true;
  }
  const once = (name: string, entry: () => Json) => {
    if (next.added.includes(name)) return;
    if (!(name in current)) servers[name] = entry();
    next.added.push(name);
  };
  for (const [name, c] of Object.entries(connectors.CATALOG)) once(name, () => http(c.url, i.signedIn(name)));
  for (const [name, s] of Object.entries(i.store)) {
    if (s.shared && !Object.hasOwn(connectors.CATALOG, name)) once(name, () => http(s.url, i.signedIn(name)));
  }
  once(CODE, () => http(codeservice.URL, i.codeMode));
  // GitHub: ours to keep in step, unless the owner had their own `github` in T3 before
  const header = i.store['github']?.header ?? '';
  const ours = next.github !== '' || !('github' in current);
  if (ours && header && sha(header) !== next.github) {
    const auth = { name: 'Authorization', value: header, sensitive: true };
    servers['github'] = http(i.store['github']?.url ?? connectors.GITHUB_MCP, enabledOf(current['github']), [auth]);
    next.github = sha(header);
  } else if (!header && next.github) {
    if ('github' in current) servers['github'] = null;
    next.github = '';
  }
  if (Object.keys(servers).length) patch['mcpServers'] = servers;
  return { patch, next };
}

// The connectors T3 serves now: signed in to T3, or GitHub once T3 has it.
export function handovers(store: connectors.Store, t3Servers: Json, seen: Seen[]): string[] {
  return Object.entries(store)
    .filter(([name, s]) => {
      if (s.t3) return false;
      if (name === 'github') return name in t3Servers;
      return seen.some((v) => v.name === name && v.signIn === 'signed-in');
    })
    .map(([name]) => name);
}

function seenOf(got: unknown): Seen[] {
  const servers = isRecord(got) && Array.isArray(got['servers']) ? got['servers'].filter(isRecord) : [];
  return servers.map((s) => ({
    name: str(s['name']),
    signIn: str(s['signIn']),
    off: s['unavailable'] === 'turned-off',
  }));
}

let nudged = false;

// The next tick syncs, instead of waiting for its turn (a sign-in or a change on the Sign-ins page).
export function nudge(): void {
  nudged = true;
}

// Brings T3 in line with the connectors and hands over what T3 serves; T3 must be ready.
export async function sync(ctx: Ctx, force = false): Promise<void> {
  const store = connectors.load(ctx);
  const state = readState(ctx);
  const codeMode = codemode.on(ctx);
  const { patch, next } = plan({
    settings: t3.t3Settings(ctx),
    store,
    signedIn: (name) => connectors.signedIn(ctx, name),
    codeMode,
    state,
  });
  const pending = Object.values(store).some((s) => !s.t3);
  const stale = ctx.now() - state.at > STATUS_S;
  if (!Object.keys(patch).length && !pending && !stale && !force) return;
  let t3Servers = serversOf(t3.t3Settings(ctx));
  await t3.withToken(
    ctx,
    'agentlab mcp servers',
    'agentlab-accounts',
    async (token) => {
      const url = t3.t3Socket(ctx);
      if (Object.keys(patch).length) {
        const saved = await t3.rpc(url, token, 'server.updateSettings', { patch });
        if (isRecord(saved)) t3Servers = serversOf(saved);
        writeState(ctx, next);
        ctx.log.info(`T3 settings updated: ${Object.keys(patch).join(', ')}`);
      }
      next.servers = seenOf(await t3.rpc(url, token, 'mcpGateway.servers', {}));
      next.at = ctx.now();
    },
    SCOPES,
  );
  for (const name of handovers(store, t3Servers, next.servers)) {
    await connectors.handOver(ctx, name);
    ctx.log.info(`${name}: T3 serves it to chats now`);
  }
  if (next.added.includes(CODE) && !next.codeMoved) {
    await codemode.unregister(ctx);
    next.codeMoved = true;
  }
  writeState(ctx, next);
}

// Code mode as T3 has it: the service and the agent notes follow T3's `code` switch.
export async function followCode(ctx: Ctx): Promise<void> {
  if (!readState(ctx).added.includes(CODE)) return; // not in T3 yet: our own setting still decides
  const want = codeOn(t3.t3Settings(ctx));
  if (want !== codemode.on(ctx)) {
    const why = await codemode.set(ctx, want);
    ctx.log.info(`code mode ${want ? 'on' : 'off'}, as T3 has it${why ? `: ${why}` : ''}`);
  }
}

// The Sign-ins page's switch, from T3 0.1.14: T3's `code` server on or off, which code mode then follows.
export async function setCode(ctx: Ctx, want: boolean): Promise<string> {
  try {
    await t3.withToken(
      ctx,
      'agentlab code mode',
      'agentlab-accounts',
      (token) =>
        t3.rpc(t3.t3Socket(ctx), token, 'server.updateSettings', {
          patch: { mcpServers: { [CODE]: http(codeservice.URL, want) } },
        }),
      SCOPES,
    );
  } catch (error) {
    return `T3 did not take it: ${error instanceof Error ? error.message : String(error)}`;
  }
  return codemode.set(ctx, want);
}

// Every tick: T3 brought in line (it is asked only when something is to send or hand over, when nudged, or every
// STATUS_S), and code mode following T3's switch.
export async function loop(ctx: Ctx): Promise<never> {
  for (;;) {
    try {
      if (ready(ctx)) {
        const force = nudged;
        nudged = false;
        await sync(ctx, force);
        await followCode(ctx);
      }
    } catch (error) {
      ctx.log.warn(`T3 MCP servers: ${error instanceof Error ? error.message : String(error)}`);
    }
    await Bun.sleep(TICK_MS);
  }
}
