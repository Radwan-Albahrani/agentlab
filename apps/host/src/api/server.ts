// The host API for the hub: contracts/host.ts and the jobs API of the host's queues, on a unix socket only the hub's
// group may open. Nothing here takes a command line or a path; every name is checked against what the host knows.
import { chmodSync, chownSync, existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Containers, DepsRun, host as calls, Usage, type HeldUpdate } from '@agentlab/contracts/host';
import { firstError, Holds, type Hold } from '@agentlab/releases';
import { liveHolds, pinsAt } from '@agentlab/releases/held';
import { refuse, serve, useContracts } from '@agentlab/contracts/fastify';
import { serveJobs } from '@agentlab/queue/fastify';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Host } from '../context.ts';
import { CHORES, DEFS } from '../jobs/defs.ts';
import type { Queues } from '../jobs/enqueue.ts';
import { cleanupLog } from '../janitor/janitor.ts';
import { listSchedules, previewCleanup, runNow } from '../jobs/schedules.ts';
import { logTail } from '../jobs/units.ts';
import { CURRENT_RELEASE, JOB_LOG_TAIL, LOG_TAIL_LINES } from '../settings.ts';
import { notices as alertNotices } from '../watch/alerts.ts';
import { startScan } from '../watch/storage.ts';
import { approveRoute, listRoutes, removeRoute } from '../watch/expose.ts';

const EMPTY_USAGE: Usage = { at: 0, disks: {}, people: {}, units: {}, pool: null, converts: {}, images: [] };

function containers(host: Host): Containers {
  const parsed = Containers.safeParse(host.store.load('containers.json'));
  return parsed.success ? parsed.data : { at: 0, items: [], stacks: [] };
}

function holdsIn(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
}

// The updates held back on the running release, newest first, each with its first error in a sentence and its log:
// the dependency job's (held.json, tried again at its next run, `retryAt`) while the release has not reached that
// version, and agentctl update's rollbacks (rolled-back.json) while the release's pin still names that version.
export function heldUpdates(dir: string, release: string, retryAt: number | null = null): HeldUpdate[] {
  const out: HeldUpdate[] = [];
  const pins = pinsAt(release);
  const rolled = Holds.safeParse(holdsIn(join(dir, 'rolled-back.json')) ?? {});
  const rolledBackNow: Record<string, Hold> = rolled.success
    ? Object.fromEntries(Object.entries(rolled.data).filter(([name, h]) => pins.get(name) === h.version))
    : {};
  const sources: [Record<string, Hold>, boolean][] = [
    [liveHolds(holdsIn(join(dir, 'held.json')), release), false],
    [rolledBackNow, true],
  ];
  for (const [holds, rolledBack] of sources) {
    for (const [name, h] of Object.entries(holds)) {
      out.push({
        name,
        version: h.version,
        check: h.check,
        at: h.at,
        rolledBack,
        error: firstError(h.check, h.log),
        log: h.log,
        retryAt: rolledBack ? null : retryAt,
      });
    }
  }
  return out.sort((a, b) => b.at - a.at);
}

// The dependency job's last run from its status.json, or null before the first (or one written before runs said this).
export function depsRun(dir: string): DepsRun | null {
  try {
    const parsed = DepsRun.safeParse(JSON.parse(readFileSync(join(dir, 'status.json'), 'utf8')));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

// A container of one of our stacks (or an extra stack the hub was given); Coolify's own only for its logs.
export function knownContainer(host: Host, name: string, forLogs: boolean): boolean {
  const row = containers(host).items.find((c) => c.name === name);
  return row !== undefined && Boolean(row.stack) && (forLogs || row.stack !== 'coolify');
}

export function app(host: Host, queues: Queues): FastifyInstance {
  const server = Fastify({ logger: false });
  useContracts(server);
  serveJobs(server, Object.values(queues), DEFS);
  serve(server, calls.health, async () => {
    await Promise.resolve();
    const usage = host.store.load('usage.json') as { at?: unknown } | undefined;
    return { ok: true as const, checkedAt: typeof usage?.at === 'number' ? usage.at : null };
  });
  serve(server, calls.containers, async () => {
    await Promise.resolve();
    return containers(host);
  });
  serve(server, calls.usage, async () => {
    await Promise.resolve();
    const parsed = Usage.safeParse(host.store.load('usage.json'));
    return parsed.success ? parsed.data : EMPTY_USAGE;
  });
  serve(server, calls.held, async () => {
    const next = (await queues[CHORES].getJobScheduler('deps-upgrade'))?.next ?? null;
    const dir = join(host.paths.state, 'deps');
    return { held: heldUpdates(dir, CURRENT_RELEASE, next), run: depsRun(dir) };
  });
  serve(server, calls.events, async (input) => {
    await Promise.resolve();
    const kinds = input.kinds
      ?.split(',')
      .map((k) => k.trim())
      .filter(Boolean);
    return { events: host.store.events(kinds, input.limit ?? 200) };
  });
  serve(server, calls.alerts, async () => {
    await Promise.resolve();
    return { notices: alertNotices(host) };
  });
  serve(server, calls.restart, async (input) => {
    if (!knownContainer(host, input.container, false)) throw refuse(404, 'unknown container');
    const row = containers(host).items.find((c) => c.name === input.container);
    const { code, out } = await host.run(['docker', 'restart', input.container]);
    const service = row?.service ?? input.container;
    host.store.event('restart', `${service} restarted from the hub`, code === 0 ? '' : out.slice(-200), code === 0);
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
    await startScan(host);
    host.store.event('scan', 'Storage rescan requested from the hub');
    return { ok: true as const };
  });
  serve(server, calls.peek, async (input) => {
    await Promise.resolve();
    const got = host.store.load(join('peek', `${input.disk}.json`));
    return {
      peek: typeof got === 'object' && got !== null && !Array.isArray(got) ? (got as Record<string, unknown>) : null,
    };
  });
  serve(server, calls.jobLog, async (input) => {
    await Promise.resolve();
    return { text: logTail(host, input.id, JOB_LOG_TAIL) };
  });
  serve(server, calls.schedules, async () => ({ schedules: await listSchedules(queues, host.cluster()) }));
  serve(server, calls.runNow, async (input) => runNow(queues, host.cluster(), input.name));
  serve(server, calls.cleanup, async () => {
    await Promise.resolve();
    return cleanupLog(host.store);
  });
  serve(server, calls.cleanupPreview, async () => previewCleanup(queues));
  serve(server, calls.publicRoutes, async () => {
    await Promise.resolve();
    return { routes: listRoutes(host) };
  });
  // the hub's signed approval is checked here: the socket alone is not taken as the owner's yes
  serve(server, calls.publicApprove, async (input) => {
    await Promise.resolve();
    return approveRoute(host, input.approval);
  });
  serve(server, calls.publicRemove, async (input) => {
    await Promise.resolve();
    if (!host.cluster().agents.some((a) => a.id === input.agent)) throw refuse(404, `no agent ${input.agent}`);
    return removeRoute(host, input.agent, input.name, input.by || 'the hub');
  });
  return server;
}

// Listens on the socket: 0660, root's, in the group of the hub's own data folder (agentctl gives it the hub's uid);
// a socket left from a run before is replaced.
export async function listen(host: Host, server: FastifyInstance): Promise<void> {
  const socket = host.paths.socket;
  rmSync(socket, { force: true });
  await server.listen({ path: socket });
  const hubData = join(host.paths.data, 'hub', 'data');
  const group = statSync(existsSync(hubData) ? hubData : join(host.paths.data, 'hub')).gid;
  chownSync(socket, 0, group);
  chmodSync(socket, 0o660);
}
