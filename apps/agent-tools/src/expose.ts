// agentlab expose | unexpose | exposed: this agent's public URLs ([public] in the cluster's config). The agent has no
// network path to the host, so each change is a request file on the agent-requests intake (@agentlab/requests): the
// host checks it for this agent and answers in ~/.agentlab/results/<id>.json within a second or two. An expose waits
// for the owner's approval on the hub; the answer says so at once, with where to approve it.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { EXPOSED_FILE } from '@agentlab/cluster';
import { newRequestId, PublicAnswer, RESULTS_DIR, Result, writeRequest, type PublicRequest } from '@agentlab/requests';

export const USAGE = `agentlab: this agent's public URLs (when the cluster has them on).
  agentlab expose <port> [name] [--path /prefix]
                          ask to publish a port of this agent on https://<name>…: it waits for your owner's
                          approval in the hub, then the URL is printed by agentlab exposed. The service must
                          listen on 0.0.0.0 (not 127.0.0.1). name defaults to the port; T3's port (3773) is public
                          only under /api/hooks/ (its webhooks). --path limits the route to one path prefix
                          (whole segments: /hook serves /hook and /hook/x, not /hook-admin).
  agentlab unexpose <name>  take it off the internet
  agentlab exposed          this agent's public URLs
Anyone on the internet can reach an exposed route: no sign-in is in front of it.
`;

export interface Deps {
  home: string;
  say: (text: string) => void;
  waitS: number;
  sleep: (ms: number) => Promise<void>;
}

export function defaults(): Deps {
  return {
    home: process.env['HOME'] || homedir(),
    say: (t) => process.stdout.write(`${t}\n`),
    waitS: 20,
    sleep: (ms) => Bun.sleep(ms),
  };
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as unknown;
  } catch {
    return undefined;
  }
}

// The request written, then the host's answer (or a timeout: the watcher is down or [public] is off).
export async function ask(d: Deps, request: PublicRequest): Promise<Result> {
  writeRequest(d.home, request);
  const path = join(d.home, RESULTS_DIR, `${request.id}.json`);
  for (let waited = 0; waited < d.waitS * 1000; waited += 250) {
    const got = Result.safeParse(readJson(path));
    if (got.success) return got.data;
    await d.sleep(250);
  }
  throw new Error(`no answer from the host in ${d.waitS} s (is its watcher running?); the request stays queued`);
}

interface Listed {
  name: string;
  port: number;
  url: string;
  status?: string;
  live?: boolean;
  why?: string;
}

// Where a route stands: live, waiting on the owner, or approved but not served yet (and why).
function standing(r: Listed): string {
  if (r.status === 'pending') return 'waiting for approval';
  if (r.live === false) return `not live yet: ${r.why ?? ''}`.trim();
  return 'live';
}

function exposed(d: Deps): number {
  const list = readJson(join(d.home, EXPOSED_FILE)) as { enabled?: boolean; routes?: Listed[] } | undefined;
  if (list?.enabled === false) d.say('public URLs are off on this cluster');
  const routes = list?.routes ?? [];
  if (!routes.length) {
    d.say('nothing is public');
    return 0;
  }
  for (const r of routes) d.say(`${r.name}\tport ${r.port}\t${r.url}\t${standing(r)}`);
  return 0;
}

export async function run(d: Deps, argv: string[]): Promise<number> {
  const args = [...argv];
  let path: string | undefined;
  const at = args.indexOf('--path');
  if (at >= 0) {
    path = args[at + 1];
    if (!path) {
      d.say('--path needs a value, e.g. --path /webhook');
      return 2;
    }
    args.splice(at, 2);
  }
  const [command, ...rest] = args;
  if (command === 'exposed' && !rest.length) return exposed(d);
  let request: PublicRequest;
  if (command === 'expose' && rest.length >= 1 && rest.length <= 2) {
    const port = Number(rest[0]);
    if (!Number.isInteger(port)) {
      d.say(`not a port: ${rest[0] ?? ''}`);
      return 2;
    }
    const name = rest[1] ?? String(port);
    request = { id: newRequestId(), action: 'expose', name, port, at: Date.now(), ...(path ? { path } : {}) };
  } else if (command === 'unexpose' && rest.length === 1 && rest[0]) {
    request = { id: newRequestId(), action: 'unexpose', name: rest[0], at: Date.now() };
  } else {
    d.say(USAGE.trimEnd());
    return command === 'help' || command === '--help' || command === '-h' ? 0 : 2;
  }
  let result: Result;
  try {
    result = await ask(d, request);
  } catch (error) {
    d.say((error as Error).message);
    return 1;
  }
  const data = PublicAnswer.safeParse(result.data);
  // the URL on a line of its own only once it is served; otherwise the answer says what it waits for
  if (result.ok && data.success && data.data.live && data.data.url) d.say(data.data.url);
  d.say(result.message);
  return result.ok ? 0 : 1;
}
