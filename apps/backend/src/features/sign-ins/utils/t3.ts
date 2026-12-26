// The owner's link of this agent to T3 Connect, through T3's own CLI in a login session like the other sign-ins: its
// screen shows the sign-in link and the code to approve. Nothing of them is logged or kept.
import { T3_LINK_MODES, type T3Link } from '@agentlab/core/accounts';
import type { T3Choice } from '@agentlab/core/t3-connect-rules';
import { isRecord } from '@agentlab/platform/utils/json';
import { join } from 'node:path';
import type { Ctx } from '@/core/agent-ctx.ts';
import { pathExists } from '@/core/files.ts';

export const T3_FLOW = 't3';
const COMMANDS = {
  publish: 't3 connect link --publish-only --headless',
  remote: 't3 connect link --headless && t3 connect publish',
} as const;
const URL_LINE = /^\s*(https:\/\/\S+)\s*$/m;
const CODE_LINE = /^\s*Code: (\S+)\s*$/m;
const FINISHED = '[login finished]';
const TUNNEL_CONFIG = 'cloud-endpoint-runtime-config.bin'; // in T3's secrets, while its link has a managed tunnel

export type T3How = keyof typeof COMMANDS;

export function t3Allowance(ctx: Ctx): T3Choice {
  const set = ctx.env.t3Connect;
  return set === 'publish' ? 'publish' : set ? 'remote' : 'off';
}

// What `t3 connect status --json` says; null while T3's CLI does not answer.
async function linkStatus(ctx: Ctx): Promise<Record<string, unknown> | null> {
  const r = await ctx.sh.run('t3 connect status --json');
  if (r.code !== 0) return null;
  try {
    const d: unknown = JSON.parse(r.out);
    return isRecord(d) ? d : null;
  } catch {
    return null;
  }
}

export async function t3LinkOf(ctx: Ctx): Promise<T3Link> {
  const allowed = t3Allowance(ctx);
  const none: T3Link = { allowed, state: 'none', mode: null, url: '', code: '', screen: '' };
  if (allowed === 'off') return { ...none, state: 'off' };
  const active = await ctx.logins.sessions.active(T3_FLOW);
  const screen = active ? await ctx.logins.sessions.screen(T3_FLOW) : '';
  const finished = screen.includes(FINISHED);
  if (finished) ctx.logins.finished(T3_FLOW);
  if (active && !finished) {
    const url = ctx.logins.link(T3_FLOW, URL_LINE.exec(screen)?.[1] ?? '');
    return { ...none, state: 'waiting', url, code: CODE_LINE.exec(screen)?.[1] ?? '', screen: screen.slice(-4000) };
  }
  const d = await linkStatus(ctx);
  let mode = T3_LINK_MODES.find((m) => m === d?.['linkMode']) ?? null;
  if (d?.['linked'] === true && d['revoked'] !== true) {
    // `linkMode` is what the CLI last asked for ("managed" for a link made in an app): the tunnel is what T3 stores
    mode = pathExists(join(ctx.paths.t3Secrets, TUNNEL_CONFIG)) ? 'managed' : 'publish_only';
    // a notifications link with activity turned off sends nothing: not connected
    if (mode === 'publish_only' && d['publishAgentActivity'] === false) return none;
    return { ...none, state: 'connected', mode };
  }
  if (d?.['desired'] === true && d['authenticated'] === true && d['revoked'] !== true)
    return { ...none, state: 'restarting', mode };
  // the command ended and left nothing linked
  return active ? { ...none, state: 'failed', screen: screen.slice(-4000) } : none;
}

// '' when started, else why not.
export async function connect(ctx: Ctx, how: T3How): Promise<string> {
  const allowed = t3Allowance(ctx);
  if (allowed === 'off') return 'Your admin turned T3 Connect off for this agent.';
  if (how === 'remote' && allowed !== 'remote') return 'Your admin allows notifications only for this agent.';
  await ctx.logins.start(T3_FLOW, COMMANDS[how]);
  return '';
}

// '' when unlinked and signed out of T3, else why not.
export async function disconnect(ctx: Ctx): Promise<string> {
  await ctx.logins.stop(T3_FLOW);
  await ctx.sh.run('t3 connect publish --disable');
  const r = await ctx.sh.run('t3 connect logout', 60_000);
  return r.code === 0 ? '' : 'T3 could not disconnect; try again.';
}
