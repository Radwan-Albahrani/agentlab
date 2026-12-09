// The hub's Accounts page: everything it shows.
import type { Page } from '@agentlab/core/accounts';
import type { Queue } from 'bullmq';
import type { Ctx } from '../../../entry/accounts/ctx.ts';
import { envfile } from '../../agent-settings/index.ts';
import { status as codeIndexStatus } from '../../code-index/index.ts';
import { codemode, connectors } from '../../connectors/index.ts';
import { pairing } from '../../pairing/accounts/index.ts';
import { browserUp } from '../../../utils/browser.ts';
import { takeFlash } from './flash.ts';
import * as onboarding from './onboarding.ts';
import * as pool from './pool.ts';
import * as signin from './signin.ts';

const PROBE_MS = 4000; // the page waits this long for a computer that went quiet

async function connector(ctx: Ctx, key: string, srv: connectors.Server): Promise<Page['connectors'][number]> {
  const out: Page['connectors'][number] = {
    key,
    name: srv.name,
    what: srv.what,
    added: srv.added,
    custom: !Object.hasOwn(connectors.CATALOG, key),
    ready: srv.added && connectors.signedIn(ctx, key),
  };
  if (srv.token) {
    const header = connectors.load(ctx)[key]?.header ?? '';
    const answer = await connectors.reach(ctx, srv.url ?? '', header, PROBE_MS);
    return { ...out, token: true, ready: answer === 'ok', offline: answer === 'offline' };
  }
  if (srv.added) out.flow = await connectors.loginState(ctx, key);
  return out;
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
    pool: await pool.state(ctx),
    devices: await pairing.devices(ctx),
    onboarding: await onboarding.state(ctx, signIns),
    env: envfile.masked(ctx.paths.envFile),
    browserUp: await browserUp(),
    codeMode: codemode.on(ctx),
    codeIndex: await codeIndexStatus(ctx, indexQueue),
  };
}
