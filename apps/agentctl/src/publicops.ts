// agentctl public ls | rm: agents' public routes ([public]) as the host watcher keeps them, and an admin's removal of
// one. Both go through the host API (the watcher owns the routes' state and rewrites the edge's file live), so a
// removal is served at once and never races the watcher.
import { client } from '@agentlab/contracts';
import { host, type PublicRouteView } from '@agentlab/contracts/host';
import * as config from './config.ts';
import { hostSocket } from './update.ts';
import { Failed, say } from './util.ts';

type Api = ReturnType<typeof apiFor>;

function apiFor(socket: string) {
  return client(
    { publicRoutes: host.publicRoutes, publicRemove: host.publicRemove },
    { base: 'http://host', unix: socket, timeoutMs: 10_000 },
  );
}

async function reach<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    throw new Failed(`the host watcher did not answer (systemctl status agentlab-watch): ${(error as Error).message}`);
  }
}

function standing(r: PublicRouteView): string {
  if (r.status === 'pending') return 'waiting for approval';
  return r.live ? 'live' : `not live yet: ${r.why}`;
}

export async function list(configPath: string, api: Api = apiFor(hostSocket(config.load(configPath)))) {
  const { routes } = await reach(() => api.publicRoutes({}));
  if (!routes.length) say('no public routes');
  for (const r of routes) say(`${r.agent}  ${r.name}  port ${r.port}  ${r.url}  ${standing(r)}`);
  return { routes };
}

export async function remove(
  configPath: string,
  agent: string,
  name: string,
  api: Api = apiFor(hostSocket(config.load(configPath))),
) {
  const done = await reach(() => api.publicRemove({ agent, name, by: 'agentctl' }));
  if (!done.ok) throw new Failed(done.message);
  say(done.message);
  return done;
}
