// The Accounts app (supervisord `accounts`): `main.ts` serves :8790 and the Docket and channels MCP relay on loopback and runs the
// agent's queue workers; `main.ts code-mode` is code mode's service (supervisord `code-mode`, only while it is on).
import { initWideEvents, logger } from '@agentlab/platform/log';
import { connection, recoverStalled, stopWorkers } from '@agentlab/platform/queue';
import { agentOf, docketSweep, modelsLoop, reposLoop, scanLoop, workers } from '@/entry/accounts/agent.ts';
import { ChannelsMcp, ChannelTools, fileAsk } from '@/features/channels/index.ts';
import { records } from '@/features/companions/index.ts';
import { clearIndexQueue, indexLoop, scheduleNightly } from '@/features/code-index/index.ts';
import { codemode } from '@/features/connectors/index.ts';
import type { Ctx } from './accounts/ctx.ts';
import { agentEnv, pathsOf } from './accounts/env.ts';
import { t3Access } from './accounts/t3.ts';
import { MIGRATIONS, openDatabase } from '@/utils/database.ts';
import { realShell } from '@/utils/shell.ts';
import { ensureKey, RelayController, register } from '@/features/docket-mcp/index.ts';
import type { AppFeatures } from '@/entry/accounts/layers.ts';
import { migrate } from '@/utils/migrate/accounts.ts';
import { FLOWS, Logins, tmuxSessions } from '@/features/sign-ins/index.ts';
import { Effect } from 'effect';
import { toMs } from '@agentlab/platform/utils/time';
import { PORT } from '@agentlab/core/accounts';
import { RELAY_PORT } from '@agentlab/core/mcp';
import Fastify from 'fastify';
import { server } from '@/entry/accounts/server.ts';

function realCtx(): Ctx {
  const env = agentEnv();
  const ctx: Ctx = {
    env,
    paths: pathsOf(env.home, env.codexHome),
    sh: realShell,
    logins: new Logins(tmuxSessions(realShell)),
    log: logger('accounts'),
    t3: t3Access(() => ctx),
    now: () => Date.now() / 1000,
    fetch,
  };
  return ctx;
}

// Each rewrites Codex's config, so one after the other.
async function setupTools(ctx: Ctx, app: AppFeatures): Promise<void> {
  await Effect.runPromise(app.connectors.migrate);
  const why = await register(ctx);
  if (why) ctx.log.warn(why);
  await Effect.runPromise(app.codeIndex.follow);
}

async function accounts(ctx: Ctx): Promise<void> {
  initWideEvents('accounts');
  const { db } = openDatabase(ctx.paths.runsDb, MIGRATIONS.accounts);
  const queue = connection();
  const agent = agentOf(ctx, db, queue);
  const { waits } = agent.features;
  await migrate(ctx, agent.agentQueue, waits, db);
  await Effect.runPromise(waits.carryOverCancelled); // nudges cancelled before every job had a cancel stay cancelled
  const adopted = await Effect.runPromise(waits.adoptJobs(toMs(ctx.now()))); // resume jobs from before runs.db kept waits
  if (adopted) ctx.log.info(`${adopted} chats a usage limit stopped keep their wait`);
  ensureKey(ctx);
  await clearIndexQueue(agent.indexQueue); // the index loop queues every build that is due again right away
  const running = workers(agent, queue);
  for (const q of [agent.agentQueue, agent.docketQueue, agent.indexQueue, agent.watchQueue, agent.lookQueue]) {
    const ids = await recoverStalled(q); // their steps follow their checkpoints: the same chats go on
    if (ids.length) ctx.log.info(`stopped by a restart, back in line: ${ids.join(', ')}`);
  }
  await docketSweep(agent); // every going Docket run looks again, and what it owes is done
  const stop = async (): Promise<void> => {
    agent.stop();
    await stopWorkers(running); // a step waiting on its chat goes back in line and follows it after the restart
    await agent.watch.mcp.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => void stop());
  process.on('SIGINT', () => void stop());
  scanLoop(agent); // chats a usage limit stopped go on after the reset
  modelsLoop(agent); // the model tiers follow T3, and the agent's instructions follow them
  reposLoop(agent); // the workspace's repositories, for the board settings' Repository menu
  indexLoop(ctx, agent.indexQueue); // the T3 projects' repositories indexed, and updated after chat turns change them
  const background = (label: string, work: Promise<unknown>) => {
    work.catch((error: unknown) => {
      ctx.log.error(`${label} failed:`, error);
    });
  };
  background('scheduling the nightly code index update', scheduleNightly(agent.indexQueue));
  background('setting up the MCP tools', setupTools(ctx, agent.app));
  background('the account pool sync', Effect.runPromise(agent.app.signIns.pool.sync));
  background('code mode', Effect.runPromise(agent.app.connectors.codeMode.follow));
  for (const flow of Object.keys(FLOWS)) void agent.signIns.refresh(flow);
  const tools = new ChannelTools(fileAsk(ctx.env.home), undefined, undefined, (name) => {
    records.botMade(ctx, name);
  });
  const channels = new ChannelsMcp(tools);
  const relay = Fastify();
  new RelayController(ctx, agent.features.chats, agent.link, channels).register(relay);
  await relay.listen({ host: '127.0.0.1', port: RELAY_PORT });
  const app = await server(agent);
  await app.listen({ host: ctx.env.bind, port: PORT });
  ctx.log.info(`accounts on ${ctx.env.bind}:${PORT}`);
}

const ctx = realCtx();
if (process.argv[2] === 'code-mode') {
  if (!(await codemode.serve(ctx))) process.exit(1);
} else if (process.argv[2] === undefined) {
  await accounts(ctx);
} else {
  ctx.log.error(`usage: ${process.argv[1] ?? 'accounts'} [code-mode]`);
  process.exit(2);
}
