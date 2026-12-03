// The companion's API for the hub (contracts' hubCompanion and jobs), on its agent's network: an ask is taken as a job
// of its own and answered at once; the jobs list is what the hub shows, retries and dismisses. Only the hub reaches it
// (the agent's container may not open connections on that network), and only with the hub's key (HUB_KEY_FILE): the
// other containers there (the WhatsApp bridge, the file manager) get nothing but /health.
import Fastify, { type FastifyInstance } from 'fastify';
import { timingSafeEqual } from 'node:crypto';
import { HUB_KEY_FILE, hubCompanion } from '@agentlab/contracts/hub-companion';
import { serve, useContracts } from '@agentlab/contracts/fastify';
import { serveJobs } from '@agentlab/queue/fastify';
import * as asks from './asks.ts';
import { optionalSecret } from './config.ts';
import * as jobs from './jobs.ts';

// Whether `authorization` carries the hub's key; never without a key to compare with.
export function fromHub(authorization: string, key = optionalSecret(HUB_KEY_FILE)): boolean {
  const want = Buffer.from(`Bearer ${key}`);
  const got = Buffer.from(authorization);
  return key.length > 0 && got.length === want.length && timingSafeEqual(got, want);
}

export function build(): FastifyInstance {
  const app = Fastify({ logger: false, bodyLimit: 64 * 1024 });
  useContracts(app);
  app.addHook('onRequest', async (req, reply) => {
    if (req.url === '/health' || fromHub(req.headers.authorization ?? '')) return;
    return reply.code(401).send({ error: 'not the hub' });
  });
  serve(app, hubCompanion.ask, async ({ id, ask }) => {
    await asks.take(id, ask);
    return { ok: true as const };
  });
  serveJobs(app, jobs.queues(), jobs.defs());
  app.get('/health', () => Promise.resolve({ ok: true }));
  return app;
}
