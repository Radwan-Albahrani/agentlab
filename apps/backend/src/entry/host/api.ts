// The host API for the hub: contracts/host.ts and the jobs API of the host's queues, on a unix socket only the hub's
// group may open. Nothing here takes a command line or a path; every name is checked against what the host knows.
// A call is checked, handed to its feature's service, and its failure said as a 502.
import { existsSync, statSync } from 'node:fs';
import { chmod, chown, rm } from '@agentlab/platform/files/fs';
import { join } from 'node:path';
import { host as calls, Usage, type Containers } from '@agentlab/core/host';
import { serveJobs } from '@agentlab/platform/queue/fastify';
import { refuse, serve, useContracts } from '@agentlab/platform/rpc/fastify';
import { Effect, type ManagedRuntime } from 'effect';
import Fastify, { type FastifyInstance } from 'fastify';
import { AlertsApplierService } from '@/features/alerts/index.ts';
import { CleanupService } from '@/features/cleanup/index.ts';
import { DepsService } from '@/features/deps/index.ts';
import { DeploysApplierService } from '@/features/deploys/index.ts';
import { EventsService } from '@/features/events/index.ts';
import { CHORES, DEFS, JobsApplierService, type HostQueues as Queues } from '@/features/jobs/index.ts';
import { containersOf, knownContainer } from '@/features/stacks/index.ts';
import { StorageApplierService, usageOf } from '@/features/storage/index.ts';
import type { WatchServices } from './layers.ts';
import type { Host } from '@/entry/host/context.ts';
import { whyOf } from '@/core/errors.ts';
import { Http } from '@/core/http.ts';
import { JOB_LOG_TAIL, LOG_TAIL_LINES } from '@/entry/host/settings.ts';

const EMPTY_USAGE: Usage = { at: 0, disks: {}, people: {}, units: {}, pool: null, converts: {}, images: [] };
const EMPTY_CONTAINERS: Containers = { at: 0, items: [], stacks: [] };

export function app(
  host: Host,
  queues: Queues,
  services: ManagedRuntime.ManagedRuntime<WatchServices, never>,
): FastifyInstance {
  const server = Fastify({ logger: false });
  useContracts(server);
  serveJobs(server, Object.values(queues), DEFS);
  const run = async <A, E>(effect: Effect.Effect<A, E, WatchServices>): Promise<A> => {
    try {
      return await services.runPromise(effect);
    } catch (error) {
      throw refuse(502, whyOf(error));
    }
  };
  const events = Effect.service(EventsService);
  serve(server, calls.health, async () => {
    await Promise.resolve();
    return { ok: true as const, checkedAt: usageOf(host.store)?.at ?? null };
  });
  serve(server, calls.containers, async () => {
    await Promise.resolve();
    return containersOf(host.store) ?? EMPTY_CONTAINERS;
  });
  serve(server, calls.usage, async () => {
    await Promise.resolve();
    const parsed = Usage.safeParse(usageOf(host.store));
    return parsed.success ? parsed.data : EMPTY_USAGE;
  });
  serve(server, calls.held, async () => {
    const next = (await queues[CHORES].getJobScheduler('deps-upgrade'))?.next ?? null;
    return run(Effect.flatMap(Effect.service(DepsService), (d) => d.held(next)));
  });
  serve(server, calls.events, async (input) => {
    const kinds = input.kinds
      ?.split(',')
      .map((k) => k.trim())
      .filter(Boolean);
    return { events: await run(Effect.flatMap(events, (e) => e.list(kinds, input.limit ?? 200))) };
  });
  serve(server, calls.event, async (input) => {
    await run(Effect.flatMap(events, (e) => e.record(input.kind, input.title, input.detail, input.ok)));
    return { ok: true as const };
  });
  serve(server, calls.alerts, async () => ({
    notices: await run(Effect.flatMap(Effect.service(AlertsApplierService), (a) => a.notices)),
  }));
  serve(server, calls.restart, async (input) => {
    if (!knownContainer(host, input.container, false)) throw refuse(404, 'unknown container');
    const row = containersOf(host.store)?.items.find((c) => c.name === input.container);
    const { code, out } = await host.run(['docker', 'restart', input.container]);
    const service = row?.service ?? input.container;
    await run(
      Effect.flatMap(events, (e) =>
        e.record('restart', `${service} restarted from the hub`, code === 0 ? '' : out.slice(-200), code === 0),
      ),
    );
    return { ok: code === 0, message: code === 0 ? `${service} restarted` : out.slice(-200) };
  });
  serve(server, calls.logs, async (input) => {
    if (!knownContainer(host, input.container, true)) throw refuse(404, 'unknown container');
    const { out } = await host.run([
      'docker',
      'logs',
      '--tail',
      String(LOG_TAIL_LINES),
      '--timestamps',
      input.container,
    ]);
    return { text: out.slice(-200_000), at: Date.now() / 1000 };
  });
  serve(server, calls.manage, async (input) => {
    if (
      input.job.op === 'stack.deploy' &&
      !existsSync(join(host.paths.compose, input.job.stack, 'docker-compose.yml'))
    ) {
      throw refuse(404, 'unknown stack');
    }
    if (input.job.op.startsWith('companion.') && 'companion' in input.job) {
      const name = input.job.companion;
      if (!host.cluster().companions.some((c) => c.name === name)) throw refuse(404, `no companion ${name}`);
    }
    return host.enqueue.manage(input.job, input.by);
  });
  serve(server, calls.convert, async (input) => host.enqueue.convert(input.disk, input.by));
  serve(server, calls.rescan, async () => {
    await run(Effect.flatMap(Effect.service(StorageApplierService), (s) => s.rescan));
    await run(Effect.flatMap(events, (e) => e.record('scan', 'Storage rescan requested from the hub')));
    return { ok: true as const };
  });
  serve(server, calls.peek, async (input) => {
    await Promise.resolve();
    const got = host.store.load(join('peek', `${input.disk}.json`));
    return {
      peek: typeof got === 'object' && got !== null && !Array.isArray(got) ? (got as Record<string, unknown>) : null,
    };
  });
  serve(server, calls.jobLog, async (input) => ({
    text: await run(Effect.flatMap(Effect.service(DeploysApplierService), (d) => d.log(input.id, JOB_LOG_TAIL))),
  }));
  serve(server, calls.schedules, async () => ({
    schedules: await run(Effect.flatMap(Effect.service(JobsApplierService), (j) => j.schedules)),
  }));
  serve(server, calls.runNow, async (input) =>
    run(Effect.flatMap(Effect.service(JobsApplierService), (j) => j.runNow(input.name))),
  );
  serve(server, calls.cleanup, async () => run(Effect.flatMap(Effect.service(CleanupService), (c) => c.log)));
  serve(server, calls.cleanupPreview, async () =>
    run(Effect.flatMap(Effect.service(JobsApplierService), (j) => j.previewCleanup)),
  );
  return server;
}

// Serves on the socket: 0660, root's, in the group of the hub's own data folder (agentctl gives it the hub's uid);
// a socket left from a run before is replaced.
export const bind = (host: Host, server: FastifyInstance) =>
  Effect.gen(function* binding() {
    const http = yield* Http;
    const socket = host.paths.socket;
    yield* rm(socket, { force: true });
    yield* http.serve(server, { path: socket });
    const hubData = join(host.paths.data, 'hub', 'data');
    const group = statSync(existsSync(hubData) ? hubData : join(host.paths.data, 'hub')).gid;
    yield* chown(socket, 0, group);
    yield* chmod(socket, 0o660);
  });
