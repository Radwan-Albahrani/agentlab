// The companion's API for the hub (contracts' hubCompanion and jobs), on its agent's network: an ask is taken as a job
// of its own and answered at once; the jobs list is what the hub shows, retries and dismisses. Only the hub reaches it
// (the agent's container may not open connections on that network), and only with the hub's key (HUB_KEY_FILE): the
// other containers there (the WhatsApp bridge, the file manager) get nothing but /health. Its channels service asks
// the companion's hooks (channel-hooks.ts) with the companion's own channels key.
import Fastify, { type FastifyInstance } from 'fastify';
import { timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { HOOKS_VERSION, hooks } from '@agentlab/core/channels';
import { HUB_KEY_FILE, hubCompanion } from '@agentlab/core/hub-companion';
import { refuse, serve, useContracts } from '@agentlab/platform/rpc/fastify';
import { serveJobs } from '@agentlab/platform/queue/fastify';
import * as asks from './asks.ts';
import * as channelHooks from './channel-hooks.ts';
import { CHANNELS_KEY, log, optionalSecret } from './config.ts';
import * as jobs from './jobs.ts';

// Whether `authorization` carries the hub's key; never without a key to compare with.
export function fromHub(authorization: string, key = optionalSecret(HUB_KEY_FILE)): boolean {
  const want = Buffer.from(`Bearer ${key}`);
  const got = Buffer.from(authorization);
  return key.length > 0 && got.length === want.length && timingSafeEqual(got, want);
}

// Whether `authorization` carries the companion's own channels key: its channels service asking a hook.
export function fromChannels(authorization: string): boolean {
  let key = '';
  try {
    key = readFileSync(CHANNELS_KEY, 'utf8').trim();
  } catch {
    key = '';
  }
  const want = Buffer.from(`Bearer ${key}`);
  const got = Buffer.from(authorization);
  return key.length > 0 && got.length === want.length && timingSafeEqual(got, want);
}

export function build(): FastifyInstance {
  const app = Fastify({ logger: false, bodyLimit: 64 * 1024 });
  useContracts(app, (where, error) => {
    log.error(`${where} failed:`, error);
    if (error instanceof Error && error.stack) log.error(error.stack);
  });
  app.addHook('onRequest', async (req, reply) => {
    if (req.url === '/health' || fromHub(req.headers.authorization ?? '')) return;
    if (req.url.startsWith(hooks.which.path) && fromChannels(req.headers.authorization ?? '')) return;
    return reply.code(401).send({ error: 'not the hub' });
  });
  serve(app, hooks.which, () => Promise.resolve({ version: HOOKS_VERSION, hooks: channelHooks.served() }));
  serve(app, hooks.ask, async ({ ask }) => {
    const answered = await channelHooks.answer(ask);
    if (!answered) throw refuse(404, `${ask.hook} is not served here`);
    return answered;
  });
  serve(app, hubCompanion.ask, async ({ id, ask }) => {
    await asks.take(id, ask);
    return { ok: true as const };
  });
  serveJobs(app, jobs.queues(), jobs.defs());
  app.get('/health', () => Promise.resolve({ ok: true }));
  return app;
}
