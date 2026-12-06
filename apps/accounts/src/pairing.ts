// T3 pairing links and paired devices; a link must name a host the pairing device can reach.
import type { z } from 'zod';
import type { Device, accounts } from '@agentlab/contracts/accounts';
import type { Ctx } from './ctx.ts';
import { isRecord, str } from './files.ts';
import { published } from './public-url.ts';
import { shQuote } from './shell.ts';

const TTL = { browser: '5m', app: '10m' } as const;
const DEVICE_SUBJECT = 'one-time-token'; // sessions from redeemed pairing links
export const NO_DEVICE = 'No such device.';

type Paired = z.infer<typeof accounts.pair.output>;

// http://host:port when T3 is published on a port and `host` is a plain host name, else ''.
function publishedBase(ctx: Ctx, host: string): string {
  const port = published(ctx.env, 't3');
  let name = host.trim().toLowerCase();
  const ok = Boolean(port) && name.length > 0 && name.length <= 253 && /^[a-z0-9][a-z0-9.-]*$/.test(name);
  if (!ok) return '';
  const domain = ctx.env.domain.toLowerCase();
  // the short tailnet name made full: a paired app keeps it, and T3 takes a name with no dot for a LAN route
  if (!name.includes('.') && domain.startsWith(`${name}.`)) name = domain;
  return `http://${name}:${port}`;
}

function hostFor(ctx: Ctx, kind: keyof typeof TTL): { host: string; reason: string } {
  if (kind === 'browser' || ctx.env.authMode === 'tailscale') {
    return { host: ctx.env.domain, reason: ctx.env.domain ? '' : 'AGENTLAB_DOMAIN is not set' };
  }
  const host = ctx.env.pairHost;
  const reason = host
    ? ''
    : "The T3 app needs its own address for this agent (pair_domain in cluster.toml), which this cluster doesn't " +
      'have. Pair in a browser instead, or ask the admin to set it up.';
  return { host, reason };
}

// host: the host the hub page was opened with (used only when T3 is published on a port).
export async function pair(ctx: Ctx, kind: keyof typeof TTL, label: string, host = ''): Promise<Paired> {
  let base = publishedBase(ctx, host);
  if (!base) {
    const found = hostFor(ctx, kind);
    if (!found.host) return { available: false, reason: found.reason };
    base = `https://${found.host}`;
  }
  const name = label.replace(/[^\w .@-]/g, '').slice(0, 40) || kind;
  const r = await ctx.sh.run(
    `t3 auth pairing create --json --ttl ${TTL[kind]} --label ${shQuote(name)} --base-url ${shQuote(base)}`,
    30_000,
  );
  let made: Record<string, unknown> = {};
  if (r.code === 0 && r.out.includes('{')) {
    try {
      const parsed: unknown = JSON.parse(r.out.slice(r.out.indexOf('{')));
      if (isRecord(parsed)) made = parsed;
    } catch {
      made = {};
    }
  }
  const token = str(made['token']) || str(made['credential']);
  if (!token) return { available: false, reason: `T3 could not make a pairing link: ${r.out.slice(-200)}` };
  return {
    available: true,
    kind,
    url: str(made['pairUrl']) || str(made['url']) || `${base}/pair#token=${token}`,
    token,
    expires: str(made['expiresAt']),
    id: str(made['id']),
  };
}

async function sessions(ctx: Ctx): Promise<unknown[]> {
  const r = await ctx.sh.run('t3 auth session list --json', 20_000);
  if (r.code !== 0) return [];
  try {
    const parsed: unknown = JSON.parse(r.out);
    return Array.isArray(parsed) ? (parsed as unknown[]) : [];
  } catch {
    return [];
  }
}

export async function devices(ctx: Ctx): Promise<z.infer<typeof Device>[]> {
  const out: z.infer<typeof Device>[] = [];
  for (const s of await sessions(ctx)) {
    if (!isRecord(s) || s['subject'] !== DEVICE_SUBJECT) continue;
    const client = isRecord(s['client']) ? s['client'] : {};
    out.push({
      id: str(s['sessionId']),
      label: str(client['label']),
      ip: str(client['ipAddress']),
      userAgent: str(client['userAgent']),
      created: str(s['issuedAt']) || str(s['createdAt']),
      lastSeen: str(s['lastConnectedAt']) || str(s['lastSeenAt']),
      expires: str(s['expiresAt']),
      connected: Boolean(s['connected']),
    });
  }
  return out.sort((a, b) => b.created.localeCompare(a.created));
}

// '' or why not; only paired devices, never other T3 sessions.
export async function revoke(ctx: Ctx, sessionId: string): Promise<string> {
  if (!(await devices(ctx)).some((d) => d.id === sessionId)) return NO_DEVICE;
  const r = await ctx.sh.run(`t3 auth session revoke ${shQuote(sessionId)}`, 20_000);
  return r.code === 0 ? '' : `T3 refused: ${r.out.slice(-200)}`;
}
