// The Accounts app (supervisord `accounts`): `main.ts` serves :8790 and the Docket and channels MCP relay on loopback and runs the
// agent's queue workers; `main.ts code-mode` is code mode's service (supervisord `code-mode`, only while it is on).
import { logger } from '@agentlab/platform/log';
import { runMain } from '@agentlab/platform/io/main';
import { connection, recoverStalled, stopWorkers } from '@agentlab/platform/queue';
import {
  agentOf,
  docketSweep,
  keepaliveLoop,
  modelsLoop,
  reposLoop,
  scanLoop,
  workers,
} from '@/entry/accounts/agent.ts';
import { ChannelsMcp, ChannelTools, fileAsk } from '@/features/channels/index.ts';
import { records } from '@/features/companions/index.ts';
import { clearIndexQueue, CodeIndexJobs, scheduleNightly } from '@/features/code-index/index.ts';
import { codemode, ConnectorsCodeserviceService } from '@/features/connectors/index.ts';
import type { Ctx } from './accounts/ctx.ts';
import { agentEnv, pathsOf } from './accounts/env.ts';
import { t3Access } from './accounts/t3.ts';
import { MIGRATIONS, openDatabase } from '@/core/database.ts';
import { Http } from '@/core/http.ts';
import { Log } from '@/core/log.ts';
import { realShell } from '@/core/shell.ts';
import type { AppFeatures } from '@/entry/accounts/layers.ts';
import { migrate } from '@/core/migrate/accounts.ts';
import { FLOWS, Logins, tmuxSessions } from '@/features/sign-ins/index.ts';
import { Effect, Layer } from 'effect';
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
  const why = await Effect.runPromise(app.docketMcp.register());
  if (why) ctx.log.warn(why);
  await Effect.runPromise(app.codeIndex.follow);
}

const accounts = (ctx: Ctx) =>
  Effect.gen(function* accountsProgram() {
    const http = yield* Http;
    const { db } = openDatabase(ctx.paths.runsDb, MIGRATIONS.accounts);
    const queue = connection();
    const agent = agentOf(ctx, db, queue);
    const { waits } = agent.features;
    yield* migrate(ctx, agent.agentQueue, waits, db);
    yield* waits.carryOverCancelled; // nudges cancelled before every job had a cancel stay cancelled
    const adopted = yield* waits.adoptJobs(toMs(ctx.now())); // resume jobs from before runs.db kept waits
    if (adopted) ctx.log.info(`${adopted} chats a usage limit stopped keep their wait`);
    yield* agent.app.docketMcp.ensureKey;
    yield* Effect.promise(() => clearIndexQueue(agent.indexQueue)); // the index loop queues every build that is due again right away
    const running = workers(agent, queue);
    for (const q of [agent.agentQueue, agent.docketQueue, agent.indexQueue, agent.watchQueue, agent.lookQueue]) {
      const ids = yield* Effect.promise(() => recoverStalled(q)); // their steps follow their checkpoints: the same chats go on
      if (ids.length) ctx.log.info(`stopped by a restart, back in line: ${ids.join(', ')}`);
    }
    yield* Effect.promise(() => docketSweep(agent)); // every going Docket run looks again, and what it owes is done
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        agent.stop();
        await stopWorkers(running); // a step waiting on its chat goes back in line and follows it after the restart
        await agent.watch.mcp.close();
      }),
    );
    scanLoop(agent); // chats a usage limit stopped go on after the reset
    modelsLoop(agent); // the model tiers follow T3, and the agent's instructions follow them
    keepaliveLoop(agent); // the usage window pings follow their switch
    reposLoop(agent); // the workspace's repositories, for the board settings' Repository menu
    Effect.runSync(CodeIndexJobs.make().indexLoop(ctx, agent.indexQueue)); // the T3 projects' repositories indexed, and updated after chat turns change them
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
    const channels = ChannelsMcp.make(tools);
    const relay = Fastify();
    yield* agent.app.docketMcpController.register(relay, agent.features.chats, agent.link, channels);
    yield* http.serve(relay, { host: '127.0.0.1', port: RELAY_PORT });
    const app = yield* Effect.promise(() => server(agent));
    yield* http.serve(app, { host: ctx.env.bind, port: PORT });
    ctx.log.info(`accounts on ${ctx.env.bind}:${PORT}`);
    return yield* Effect.never;
  });

const ctx = realCtx();
if (process.argv[2] === 'code-mode') {
  runMain(
    Effect.promise(() =>
      codemode.serve(ctx, (c) => Effect.runPromise(ConnectorsCodeserviceService.make().serve(c))),
    ).pipe(Effect.flatMap((served) => (served ? Effect.void : Effect.sync(() => process.exit(1))))),
  );
} else if (process.argv[2] === undefined) {
  runMain(Effect.scoped(accounts(ctx)).pipe(Effect.provide(Layer.mergeAll(Log.layer('accounts'), Http.layer))));
} else {
  ctx.log.error(`usage: ${process.argv[1] ?? 'accounts'} [code-mode]`);
  process.exit(2);
}
