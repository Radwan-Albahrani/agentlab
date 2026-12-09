// The Accounts app's HTTP side on :8790, which the agent's companions reach too (and a companion reads other people's
// messages): the owner's routes need the key only the hub and the gate have (~/.config/agent/accounts-key), each
// companion's bridge routes its own key, the jobs API either (the owner's job commands in a companion's chats), the
// Docket link the agent's link key; health and the two redirects (/ and /browser, which the edge sends behind the
// gate) need none.
import { Effect, ManagedRuntime } from 'effect';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { accounts, KEY_HEADER } from '@agentlab/core/accounts';
import { KEY_HEADER as BRIDGE_KEY_HEADER, health } from '@agentlab/core/bridge';
import { refuse, serve, useContracts } from '@agentlab/platform/rpc/fastify';
import { serveJobs } from '@agentlab/platform/queue/fastify';
import type { Agent } from './agent.ts';
import { tellCompanions } from './agent.ts';
import {
  BridgeController,
  companionOf,
  Runtime,
  RuntimeController,
  useCompanions,
  type Run,
} from '../features/chats/index.ts';
import { CompanionInvalid, records as companions } from '../features/companions/index.ts';
import { publicUrl } from '../features/agent-settings/index.ts';
import { browserUp } from '../utils/browser.ts';
import { keyMatches } from '../utils/key.ts';
import { DEFS, release } from '../entry/accounts/queue.ts';
import { add } from '@agentlab/platform/queue';
import { toMs } from '@agentlab/platform/utils/time';
import { loginChangedAt } from '../features/sign-ins/index.ts';
import { WATCH_DEFS, serveWatchBridge, serveWatchOwner } from '../features/watches/accounts/index.ts';

const NO_BROWSER =
  '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
  '<meta http-equiv="refresh" content="5"><title>No browser open</title>' +
  '<style>body{font:16px/1.5 system-ui,sans-serif;margin:0;display:grid;place-items:center;min-height:100vh;' +
  'background:#f5f5f7;color:#1d1d1f}@media(prefers-color-scheme:dark){body{background:#000;color:#f5f5f7}}' +
  'main{max-width:28rem;padding:1.5rem}p{color:#86868b}</style>' +
  "<main><h1>No browser open right now</h1><p>The agent's screen appears here while it uses Chrome (for example" +
  ' when it tests a page). This page checks again every few seconds.</p></main>';

function bad(error: unknown): never {
  if (error instanceof CompanionInvalid) throw refuse(400, error.message);
  throw error;
}

export async function server(a: Agent): Promise<FastifyInstance> {
  const { ctx } = a;
  useCompanions(companions);
  const runtime = ManagedRuntime.make(
    Runtime.layer(ctx, (thread) => Effect.runPromise(a.features.waits.cancelledIn(thread, toMs(ctx.now())))),
  );
  const run: Run = (work) => runtime.runPromise(work);
  const app = Fastify({ bodyLimit: 1_048_576 });
  app.addHook('onClose', () => runtime.dispose());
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
    ownerRoutes(owner, a, run);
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
  BridgeController.serve(app, {
    ctx,
    features: a.features,
    releasing: async (thread) => {
      await add(a.agentQueue, release, { thread }, { jobId: `release-${thread.replaceAll(':', '_')}` });
    },
    changedAt: () => loginChangedAt(ctx),
    also: (scope, caller) => {
      serveWatchBridge(scope, a.watch, caller);
    },
    run,
  });
  await a.app.linkEndpoint.routes(app, a.link);
  return app;
}

// What the hub (for the agent's owner) and the gate ask: sign-ins, pairing and devices, env vars, nudges and companion
// records. A companion never has their key.
function ownerRoutes(app: FastifyInstance, a: Agent, run: Run): void {
  const { ctx } = a;
  serveWatchOwner(app, a.watch);
  a.app.signInsController.routes(app);
  a.app.agentsController.routes(app);
  RuntimeController.owner(app, run);
  a.app.pairing.routes(app);
  a.features.waitsController.routes(app, () => toMs(ctx.now()));
  a.features.modelsController.routes(app);
  a.app.settings.routes(app);

  const changed = () => {
    const client = a.link.client;
    if (client) {
      void tellCompanions(ctx, client, a.pipeline.workspace).catch((error: unknown) => {
        ctx.log.warn('telling Docket our companions failed:', error);
      });
    }
  };
  serve(app, accounts.companions, async () => ({
    companions: companions.list(ctx),
    connectors: await Effect.runPromise(a.app.connectors.added),
    own: companions.ownTools(ctx),
  }));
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
        if (input.connectors) throw new CompanionInvalid({ reason: "The agent's own chats have all its connectors." });
        companions.setOwnTools(ctx, input.tools ?? []);
      } else {
        const c = companions.find(ctx, input.companion);
        if (!c) throw new CompanionInvalid({ reason: 'No such companion.' });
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
