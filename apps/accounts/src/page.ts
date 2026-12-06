// The hub's Accounts page: everything it shows (page) and its buttons (act).
import type { Page } from '@agentlab/contracts/accounts';
import type { Queue } from 'bullmq';
import { browserUp, openCallback } from './callback.ts';
import * as codeindex from './codeindex.ts';
import { status as codeIndexStatus } from './codeindex-job.ts';
import * as codemode from './codemode.ts';
import * as connectors from './connectors.ts';
import type { Ctx } from './ctx.ts';
import * as envfile from './envfile.ts';
import { takeFlash } from './flash.ts';
import * as onboarding from './onboarding.ts';
import * as pairing from './pairing.ts';
import * as pool from './pool.ts';
import * as signin from './signin.ts';
import * as t3mcp from './t3mcp.ts';

// An action or target the page does not have (a 400, never a message to show).
export class Unknown extends Error {}

async function connector(ctx: Ctx, key: string, srv: connectors.Server): Promise<Page['connectors'][number]> {
  const out: Page['connectors'][number] = {
    key,
    name: srv.name,
    what: srv.what,
    added: srv.added,
    custom: !Object.hasOwn(connectors.CATALOG, key),
    ready: srv.added && connectors.signedIn(ctx, key),
  };
  if (srv.added) out.flow = await connectors.loginState(ctx, key);
  return out;
}

// From T3 0.1.14 the MCP servers chats get are T3's, and the page shows them as T3 last said (asked again soon).
function t3Servers(ctx: Ctx): Pick<Page, 't3Mcp'> {
  if (!t3mcp.ready(ctx)) return {};
  t3mcp.nudge();
  const names = new Map([
    ...Object.entries(connectors.CATALOG).map(([k, c]): [string, string] => [k, c.name]),
    ['github', 'GitHub'],
  ]);
  const servers = t3mcp.readState(ctx).servers.filter((s) => s.name !== 'code');
  return { t3Mcp: { servers: servers.map((s) => ({ ...s, title: names.get(s.name) ?? s.name })) } };
}

export async function page(ctx: Ctx, signIns: signin.SignIns, indexQueue?: Queue): Promise<Page> {
  const flow = (f: string) => signin.flowOf(ctx, signIns, f);
  const github = { ...(await flow('github')), mcpReady: 'github' in connectors.load(ctx) };
  return {
    agent: ctx.env.agentId,
    owner: ctx.env.owner,
    notice: takeFlash(ctx),
    keys: Object.entries(signin.KEYS).map(([label, value]) => ({ label, value })),
    ai: await Promise.all(signin.AI_FLOWS.map(flow)),
    github,
    tools: await Promise.all(signin.TOOL_FLOWS.map(flow)),
    connectors: await Promise.all(Object.entries(connectors.servers(ctx)).map(([k, s]) => connector(ctx, k, s))),
    ...t3Servers(ctx),
    pool: await pool.state(ctx),
    devices: await pairing.devices(ctx),
    onboarding: await onboarding.state(ctx, signIns),
    env: envfile.masked(ctx.paths.envFile),
    browserUp: await browserUp(),
    codeMode: codemode.on(ctx),
    codeIndex: await codeIndexStatus(ctx, indexQueue),
  };
}

// '' when done, or a message to show; an unknown action throws Unknown.
export async function act(ctx: Ctx, signIns: signin.SignIns, body: Record<string, unknown>): Promise<string> {
  const action = typeof body['action'] === 'string' ? body['action'] : '';
  const target = typeof body['p'] === 'string' ? body['p'] : '';
  const text = (key: string) => {
    const v = body[key];
    return (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '').trim();
  };
  if (action === 'code-mode') {
    const on = Boolean(body['on']);
    return t3mcp.ready(ctx) && t3mcp.readState(ctx).added.includes('code')
      ? t3mcp.setCode(ctx, on)
      : codemode.turn(ctx, on);
  }
  if (action === 'code-index') return codeindex.turn(ctx, Boolean(body['on']));
  if (action === 'token' && target === 'github') return signin.saveGithubToken(ctx, signIns, text('token'));
  try {
    if (action.startsWith('pool-')) return await pool.act(ctx, action, target, text);
    // the shared sign-in steps send plain send / stop / key for a pool sign-in too
    if (Object.hasOwn(pool.FLOWS, target)) return await pool.act(ctx, `pool-${action}`, target, text);
  } catch (error) {
    if (error instanceof pool.Refused) throw new Unknown(error.message);
    throw error;
  }
  if (action.startsWith('mcp-')) return connectorAction(ctx, action, target, text);
  return signinAction(ctx, signIns, action, target, text);
}

async function connectorAction(ctx: Ctx, action: string, name: string, text: (key: string) => string): Promise<string> {
  if (t3mcp.ready(ctx)) return 'MCP servers are added and signed in to in T3 now: Settings → Tools.';
  if (action === 'mcp-custom') return connectors.addCustom(ctx, text('name').toLowerCase(), text('url'));
  if (action === 'mcp-add') {
    const entry = Object.hasOwn(connectors.CATALOG, name) ? connectors.CATALOG[name] : undefined;
    if (!entry) throw new Unknown('Unknown connector.');
    const added = await connectors.addShared(ctx, name, entry.url);
    if (!added.ok) return `Could not add ${entry.name}: ${added.out.slice(0, 200)}`;
    await connectors.startLogin(ctx, name);
    return '';
  }
  const servers = connectors.servers(ctx);
  if (!Object.hasOwn(servers, name) || !servers[name]?.added) throw new Unknown('Unknown connector.');
  if (action === 'mcp-login') await connectors.startLogin(ctx, name);
  else if (action === 'mcp-send') {
    if (!connectors.LOCAL_CALLBACK.test(text('text'))) {
      return 'Paste the whole address the browser landed on (it starts with localhost: or 127.0.0.1:).';
    }
    await openCallback(ctx, text('text'));
  } else if (action === 'mcp-stop') await ctx.logins.stop(connectors.flowOf(name));
  else if (action === 'mcp-remove') await connectors.remove(ctx, name);
  else throw new Unknown('Unknown action.');
  return '';
}

async function signinAction(
  ctx: Ctx,
  signIns: signin.SignIns,
  action: string,
  flow: string,
  text: (key: string) => string,
): Promise<string> {
  if (!Object.hasOwn(signin.FLOWS, flow)) throw new Unknown('Unknown sign-in.');
  if (action === 'start') await signin.start(ctx, flow, text('how') || 'default');
  else if (action === 'send') await signin.send(ctx, flow, text('text'));
  else if (action === 'key') await signin.key(ctx, flow, text('key'));
  else if (action === 'stop') await ctx.logins.stop(flow);
  else if (action === 'logout') await signin.logout(ctx, signIns, flow);
  else throw new Unknown('Unknown action.');
  return '';
}
