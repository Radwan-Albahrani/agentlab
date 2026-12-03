// The companion's API for the hub (contracts' hubCompanion and jobs), on its agent's network: an ask is taken as a job
// of its own and answered at once; the jobs list is what the hub shows, retries and dismisses. Only the hub reaches it
// (the agent's container may not open connections on that network).
import Fastify, { type FastifyInstance } from 'fastify';
import { hubCompanion } from '@agentlab/contracts/hub-companion';
import { serve, useContracts } from '@agentlab/contracts/fastify';
import { serveJobs } from '@agentlab/queue/fastify';
import * as asks from './asks.ts';
import * as jobs from './jobs.ts';

export function build(): FastifyInstance {
  const app = Fastify({ logger: false, bodyLimit: 64 * 1024 });
  useContracts(app);
  serve(app, hubCompanion.ask, async ({ id, ask }) => {
    await asks.take(id, ask);
    return { ok: true as const };
  });
  serveJobs(app, jobs.queues(), jobs.defs());
  app.get('/health', () => Promise.resolve({ ok: true }));
  return app;
}
