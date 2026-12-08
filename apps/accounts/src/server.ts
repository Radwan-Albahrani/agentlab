// The Accounts app's HTTP side on :8790, which the agent's companions reach too (and a companion reads other people's
// messages): the owner's routes need the key only the hub and the gate have (~/.config/agent/accounts-key), each
// companion's bridge routes its own key, the jobs API either (the owner's job commands in a companion's chats), the
// Docket link the agent's link key; health and the two redirects (/ and /browser, which the edge sends behind the
// gate) need none.
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { accounts, KEY_HEADER } from '@agentlab/core/accounts';
import { KEY_HEADER as BRIDGE_KEY_HEADER, health } from '@agentlab/core/bridge';
import { refuse, serve, useContracts } from '@agentlab/platform/rpc/fastify';
import { serveJobs } from '@agentlab/platform/queue/fastify';
import type { Agent } from './agent.ts';
import { tellCompanions } from './agent.ts';
import { companionOf, serveBridge } from './bridge.ts';
import { browserUp } from './callback.ts';
import * as companions from './companions.ts';
import * as connectors from './connectors.ts';
import { keyMatches, serveLink } from './docket/link.ts';
import * as envfile from './envfile.ts';
import * as onboarding from './onboarding.ts';
import * as page from './page.ts';
import * as pairing from './pairing.ts';
import { publicUrl } from './public-url.ts';
import { DEFS } from './queue.ts';
import * as resumer from './resumer.ts';
import * as signin from './signin.ts';
import { summary } from './summary.ts';
import { t3, t3Of } from './t3.ts';
import { WATCH_DEFS } from './watch/jobs.ts';
import { serveWatchOwner } from './watch/routes.ts';

const NO_BROWSER =
  '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
  '<meta http-equiv="refresh" content="5"><title>No browser open</title>' +
  '<style>body{font:16px/1.5 system-ui,sans-serif;margin:0;display:grid;place-items:center;min-height:100vh;' +
  'background:#f5f5f7;color:#1d1d1f}@media(prefers-color-scheme:dark){body{background:#000;color:#f5f5f7}}' +
  'main{max-width:28rem;padding:1.5rem}p{color:#86868b}</style>' +
  "<main><h1>No browser open right now</h1><p>The agent's screen appears here while it uses Chrome (for example" +
  ' when it tests a page). This page checks again every few seconds.</p></main>';

function bad(error: unknown): never {
  if (error instanceof page.Unknown || error instanceof companions.CompanionError) throw refuse(400, error.message);
  throw error;
}

export async function server(a: Agent): Promise<FastifyInstance> {
  const { ctx } = a;
  const app = Fastify({ bodyLimit: 1_048_576 });
  useContracts(app);
  app.addHook('onRequest', (_req, reply, done) => {
    reply.header('cache-control', 'no-store');
    done();
  });

  serve(app, health, () => Promise.resolve({ ok: true }));
  app.get('/', async (req, reply) => {
    const host = req.headers['x-forwarded-host'] ?? req.headers.host ?? '';
    const proto = req.headers['x-forwarded-proto'] ?? 'https';
    const hub = publicUrl(ctx.env, 'hub', String(host), String(proto));
    if (!hub) return reply.code(404).type('text/plain').send('open this page from the hub');
    return reply.redirect(`${hub}/agents/${ctx.env.agentId}/accounts`, 302);
  });
  app.get('/browser', async (req, reply) => {
    const host = String(req.headers['x-forwarded-host'] ?? req.headers.host ?? '');
    const proto = String(req.headers['x-forwarded-proto'] ?? 'https');
    const view = (await browserUp()) ? publicUrl(ctx.env, 'browser', host, proto) : '';
    if (!view) return reply.code(503).type('text/html; charset=utf-8').send(NO_BROWSER);
    const ws = `${new URL(view).pathname.replace(/^\/+|\/+$/g, '')}/websockify`.replace(/^\/+/, ''); // under the edge's prefix
    return reply.redirect(`${view}/vnc.html?autoconnect=1&resize=scale&path=${ws}`, 302);
  });

  const header = (req: FastifyRequest, name: string): string => {
    const given = req.headers[name];
    return typeof given === 'string' ? given : '';
  };
  const owners = (req: FastifyRequest): boolean => keyMatches(ctx.paths.accountsKey, header(req, KEY_HEADER));
  app.register((owner, _opts, done) => {
    owner.addHook('onRequest', async (req, reply) => {
      if (!owners(req)) return reply.code(403).send({ error: 'only the hub and the gate call this' });
    });
    ownerRoutes(owner, a);
    done();
  });
  // the agent's jobs: the hub's Jobs page, and the owner's job commands in their companions' chats
  app.register((jobs, _opts, done) => {
    jobs.addHook('onRequest', async (req, reply) => {
      if (!owners(req) && !companionOf(ctx, header(req, BRIDGE_KEY_HEADER)))
        return reply.code(403).send({ error: 'only the hub, the gate and its companions call this' });
    });
    serveJobs(jobs, [a.agentQueue, a.docketQueue, a.indexQueue, a.watchQueue, a.lookQueue], [...DEFS, ...WATCH_DEFS]);
    done();
  });
  serveBridge(app, { ctx, db: a.db, grants: a.grants, agentQueue: a.agentQueue, watch: a.watch });
  await serveLink(app, ctx, a.link);
  return app;
}

// What the hub (for the agent's owner) and the gate ask: sign-ins, pairing and devices, env vars, nudges and companion
// records. A companion never has their key.
function ownerRoutes(app: FastifyInstance, a: Agent): void {
  const { ctx, signIns } = a;
  serveWatchOwner(app, a.watch);
  serve(app, accounts.page, () => page.page(ctx, signIns, a.indexQueue));
  serve(app, accounts.act, async (input) => ({ message: await page.act(ctx, signIns, input).catch(bad) }));
  serve(app, accounts.state, async (input) => {
    if (Object.hasOwn(signin.FLOWS, input.p)) return signin.flowOf(ctx, signIns, input.p);
    const name = input.p.startsWith('mcp-') ? input.p.slice(4) : '';
    if (name && Object.hasOwn(connectors.load(ctx), name)) return connectors.loginState(ctx, name);
    throw refuse(404, 'no such sign-in');
  });
  serve(app, accounts.summary, () => summary(ctx, signIns, a.indexQueue));
  serve(app, accounts.t3App, () => t3(t3Of(ctx).appIds));
  serve(app, accounts.t3Watch, (input) => t3(t3Of(ctx).watched(input)));
  serve(app, accounts.onboarding, () => onboarding.state(ctx, signIns));
  serve(app, accounts.finishOnboarding, async () => {
    const why = await onboarding.finish(ctx, signIns);
    if (why) throw refuse(409, why);
    return onboarding.state(ctx, signIns);
  });
  serve(app, accounts.devices, async () => ({ devices: await pairing.devices(ctx) }));
  serve(app, accounts.revokeDevice, async (input) => {
    const why = await pairing.revoke(ctx, input.id);
    if (why) throw refuse(why === pairing.NO_DEVICE ? 404 : 502, why);
    return { ok: true as const };
  });
  serve(app, accounts.pair, (input) => pairing.pair(ctx, input.kind, input.label, input.host));
  serve(app, accounts.browserSession, async (input) => ({ cookies: await pairing.browserSession(ctx, input) }));
  serve(app, accounts.nudges, async () => ({ nudges: await resumer.listing(a.agentQueue) }));
  serve(app, accounts.nudgeNow, async (input) => {
    const why = await resumer.nudgeNow(ctx, a.agentQueue, input.run);
    if (why) throw refuse(409, why);
    return { ok: true as const };
  });
  serve(app, accounts.nudgeAll, () => resumer.nudgeAll(ctx, a.agentQueue));
  serve(app, accounts.nudgeCancel, async (input) => {
    const why = await resumer.cancel(ctx, a.agentQueue, input.run);
    if (why) throw refuse(409, why);
    return { ok: true as const };
  });
  serve(app, accounts.nudgeRestore, async (input) => {
    const why = await resumer.restore(ctx, a.agentQueue, input.run);
    if (why) throw refuse(409, why);
    return { ok: true as const };
  });
  serve(app, accounts.envValue, (input) =>
    Promise.resolve({ key: input.k, value: envfile.load(ctx.paths.envFile)[input.k] ?? null }),
  );
  const applied = (r: envfile.Applied) => ({ errors: r.errors, count: r.count });
  serve(app, accounts.envSet, (input) => {
    const r = envfile.set(ctx.paths.envFile, input.key, input.value);
    if (!r.ok) throw refuse(400, r.errors.join(' '));
    return Promise.resolve(applied(r));
  });
  serve(app, accounts.envDelete, (input) => Promise.resolve(applied(envfile.remove(ctx.paths.envFile, input.key))));
  serve(app, accounts.envImport, (input) =>
    Promise.resolve(applied(envfile.importText(ctx.paths.envFile, input.text))),
  );

  const changed = () => {
    const client = a.link.client;
    if (client) {
      void tellCompanions(ctx, client, a.pipeline.workspace).catch((error: unknown) => {
        ctx.log.warn('telling Docket our companions failed:', error);
      });
    }
  };
  serve(app, accounts.companions, () => {
    const added = connectors.load(ctx);
    return Promise.resolve({
      companions: companions.list(ctx),
      connectors: Object.entries(connectors.servers(ctx))
        .filter(([n]) => n in added)
        .map(([name, s]) => ({ name, what: s.what })),
      own: companions.ownTools(ctx),
    });
  });
  serve(app, accounts.saveCompanion, (input) => {
    try {
      const kept = companions.save(ctx, input);
      changed();
      return Promise.resolve(kept);
    } catch (error) {
      return bad(error);
    }
  });
  serve(app, accounts.deleteCompanion, (input) => {
    try {
      companions.remove(ctx, input.id);
      changed();
      return Promise.resolve({ ok: true as const });
    } catch (error) {
      return bad(error);
    }
  });
  serve(app, accounts.setTools, (input) => {
    try {
      if (input.companion === 'agent') {
        if (input.connectors) throw new companions.CompanionError("The agent's own chats have all its connectors.");
        companions.setOwnTools(ctx, input.tools ?? []);
      } else {
        const c = companions.find(ctx, input.companion);
        if (!c) throw new companions.CompanionError('No such companion.');
        companions.save(ctx, {
          id: c.id,
          ...(input.tools ? { tools: input.tools } : {}),
          ...(input.connectors ? { connectors: input.connectors } : {}),
        });
      }
      changed();
      return Promise.resolve({ ok: true as const });
    } catch (error) {
      return bad(error);
    }
  });
}
