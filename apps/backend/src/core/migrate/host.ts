// The first start of the TypeScript host carries over what the Python watcher left in flight, once: the admin's queued
// jobs (jobs/queue/*.json) and the ones running in their units, the hub's pending button presses (requests/), and the
// agents' requests in the old <action>~companion~<name> form, each answered in that old form. Every step is recorded in
// <watch>/.migrations.json when done (a second start skips it), backs up what it takes in <watch>/.pre-ts/<step>/, and
// removes an input only once its job is in the queue.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { COMPANION_NAME } from '@agentlab/core/names';
import { DISK, Manage } from '@agentlab/core/host';
import { writeJsonAtomicEffect } from '@agentlab/platform/files';
import { copyFile, mkdir, rm, symlink } from '@agentlab/platform/files/fs';
import { SafeFolder } from '@agentlab/platform/files/safe';
import type { FsError } from '@agentlab/platform/io/errors';
import { Effect } from 'effect';
import { MAX_REQUEST_BYTES, REQUESTS_DIR, type Request } from '@agentlab/platform/requests';
import type { Queue } from 'bullmq';
import { OLD_REQUEST, takeOld } from '@/features/companions/index.ts';
import { logPath, type UnitRun } from '@/features/deploys/index.ts';
import { manageJob } from '@/features/jobs/index.ts';
import { knownContainer } from '@/features/stacks/index.ts';
import { startScan } from '@/features/storage/index.ts';
import type { Host, JobRef } from '@/entry/host/context.ts';

const OLD_JOB = /^\d{10}-[0-9a-f]{8}$/;

export interface Migrator {
  host: Host;
  hostQueue: Queue; // where manage jobs go
  request: (agent: string, request: Request, legacy: string) => Promise<JobRef>;
}

type Record_ = Record<string, number>; // step -> when it was done (epoch ms)

function recordPath(host: Host): string {
  return join(host.paths.watch, '.migrations.json');
}

function done(host: Host): Record_ {
  try {
    return JSON.parse(readFileSync(recordPath(host), 'utf8')) as Record_;
  } catch {
    return {};
  }
}

const backupDir = (host: Host, step: string): Effect.Effect<string, FsError> => {
  const dir = join(host.paths.watch, '.pre-ts', step);
  return Effect.as(mkdir(dir, { recursive: true, mode: 0o700 }), dir);
};

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '');

// A Python job's {op, args} as the contract's Manage; undefined when it doesn't fit (the job then fails with why).
export function manageOf(op: string, args: Record<string, unknown>): Manage | undefined {
  const optional = (k: string, v: unknown): Record<string, string> => (str(v) ? { [k]: str(v) } : {});
  const raw: Record<string, unknown> = { op };
  if (op === 'agent.add')
    Object.assign(
      raw,
      { id: args['id'], email: args['email'] },
      optional('memory', args['memory']),
      optional('cpus', args['cpus']),
    );
  else if (op === 'agent.set')
    Object.assign(raw, { id: args['id'] }, optional('memory', args['memory']), optional('cpus', args['cpus']));
  else if (op === 'agent.remove') Object.assign(raw, { id: args['id'], deleteData: args['delete_data'] === true });
  else if (op === 'storage.set')
    Object.assign(raw, optional('personSize', args['person_size']), optional('hostReserve', args['host_reserve']));
  else Object.assign(raw, { disk: args['disk'] });
  const parsed = Manage.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

const addManage = (
  m: Migrator,
  id: string,
  op: string,
  args: Record<string, unknown>,
  by: string,
  run?: UnitRun,
): Effect.Effect<void> =>
  Effect.promise(async () => {
    const jobId = `manage-${id}`;
    if (await m.hostQueue.getJob(jobId)) return;
    if (op === 'storage.convert' && DISK.test(str(args['disk']))) {
      // the conversion job starts it, or follows the one under way
      await m.host.enqueue.convert(str(args['disk']), by);
      return;
    }
    const job = manageOf(op, args);
    // a job that doesn't fit is still added: its worker fails it at once with why, so it shows instead of vanishing
    const data = job ? { job, by, ...(run ? { run } : {}) } : { job: { op, ...args }, by };
    await m.hostQueue.add(manageJob.name, data, { ...manageJob.options, jobId });
  });

// jobs/queue/<id>.json -> manage jobs, oldest first.
const manageQueue = (m: Migrator): Effect.Effect<void, FsError> =>
  Effect.gen(function* queueing() {
    const dir = join(m.host.paths.watch, 'jobs', 'queue');
    if (!existsSync(dir)) return;
    const backup = yield* backupDir(m.host, 'manage-queue');
    for (const name of readdirSync(dir).sort()) {
      if (!name.endsWith('.json')) continue; // the hub's <id>.json.tmp, never finished
      const path = join(dir, name);
      yield* copyFile(path, join(backup, name));
      let raw: { id?: unknown; op?: unknown; args?: unknown; by?: unknown } = {};
      try {
        raw = JSON.parse(readFileSync(path, 'utf8')) as typeof raw;
      } catch {
        raw = {};
      }
      const id = str(raw.id);
      if (OLD_JOB.test(id)) {
        const args = typeof raw.args === 'object' && raw.args !== null ? (raw.args as Record<string, unknown>) : {};
        yield* addManage(m, id, str(raw.op), args, str(raw.by));
        const added = yield* Effect.promise(() => m.hostQueue.getJob(`manage-${id}`));
        if (!added && str(raw.op) !== 'storage.convert') continue; // kept for the next start
      }
      yield* rm(path, { force: true });
    }
  });

// jobs/<id>.json still running in its unit -> a manage job that follows that unit to its end.
const runningJobs = (m: Migrator): Effect.Effect<void, FsError> =>
  Effect.gen(function* running() {
    const dir = join(m.host.paths.watch, 'jobs');
    if (!existsSync(dir)) return;
    const backup = yield* backupDir(m.host, 'running-jobs');
    for (const name of readdirSync(dir).sort()) {
      const id = name.slice(0, -'.json'.length);
      if (!name.endsWith('.json') || !OLD_JOB.test(id)) continue;
      let job: { op?: unknown; args?: unknown; by?: unknown; state?: unknown; started?: unknown };
      try {
        job = JSON.parse(readFileSync(join(dir, name), 'utf8')) as typeof job;
      } catch {
        continue;
      }
      if (job.state !== 'running') continue;
      yield* copyFile(join(dir, name), join(backup, name));
      const run: UnitRun = {
        unit: `agentlab-job-${id}`,
        rc: join(dir, `${id}.rc`),
        log: join(dir, `${id}.log`),
        from: 0,
        startedAt: typeof job.started === 'number' ? job.started : 0,
      };
      // the hub reads a job's log by its job id
      const link = logPath(m.host, `manage-${id}`);
      if (!existsSync(link) && existsSync(run.log)) yield* symlink(run.log, link);
      const args = typeof job.args === 'object' && job.args !== null ? (job.args as Record<string, unknown>) : {};
      yield* addManage(m, id, str(job.op), args, str(job.by), run);
    }
  });

// requests/<action>~<target>: the hub's buttons pressed just before the update.
const hubRequests = (m: Migrator): Effect.Effect<void, FsError> =>
  Effect.gen(function* pressed() {
    const { host } = m;
    const dir = join(host.paths.watch, 'requests');
    if (!existsSync(dir)) return;
    const names = readdirSync(dir).sort();
    yield* writeJsonAtomicEffect(join(yield* backupDir(host, 'hub-requests'), 'names.json'), names);
    for (const name of names) {
      const [action = '', ...rest] = name.split('~');
      const target = rest.join('~');
      const parts = target.split('~');
      const companion = parts[0] === 'companion' && COMPANION_NAME.test(parts[1] ?? '') ? (parts[1] ?? '') : '';
      const known = companion && host.cluster().companions.some((c) => c.name === companion);
      if (action === 'rescan') yield* Effect.promise(() => startScan(host));
      else if (action === 'cleanup') yield* Effect.promise(() => host.enqueue.janitor('from the hub'));
      else if (action === 'restart' && knownContainer(host, target, false))
        yield* Effect.promise(() => host.run(['docker', 'restart', target]));
      else if (action === 'deploy' && /^agentlab-[a-z0-9-]+$/.test(target))
        yield* Effect.promise(() => host.enqueue.manage({ op: 'stack.deploy', stack: target }, 'hub'));
      else if (action === 'remove' && known && parts.length === 2)
        yield* Effect.promise(() => host.enqueue.manage({ op: 'companion.remove', companion }, 'hub'));
      yield* rm(join(dir, name), { force: true }); // logs~: the hub asks again, now through the API
    }
  });

// Each agent's old-form request files -> answered at once (secret, settings) or request jobs answered in the old form;
// each backed up first, a secret's value left out. (The watcher's intake takes the ones written after this start.)
const agentRequests = (m: Migrator): Effect.Effect<void, FsError> =>
  Effect.gen(function* asked() {
    const { host } = m;
    for (const a of host.cluster().agents) {
      const home = join(a.path, 'home');
      if (!a.path || !existsSync(home)) continue;
      let folder: SafeFolder;
      try {
        folder = new SafeFolder(home, REQUESTS_DIR);
      } catch {
        continue;
      }
      using requests = folder;
      const backup = join(yield* backupDir(host, 'agent-requests'), a.id);
      for (const filename of requests.names()) {
        const match = OLD_REQUEST.exec(filename);
        if (!match || filename.endsWith('.tmp') || !requests.isFile(filename)) continue;
        const action = match[1] ?? '';
        const text = requests.read(filename, MAX_REQUEST_BYTES + 1) ?? '';
        let payload: unknown;
        try {
          payload = JSON.parse(text);
        } catch {
          payload = undefined;
        }
        // the backup never holds a secret's value
        yield* mkdir(backup, { recursive: true, mode: 0o700 });
        const kept =
          action === 'secret' && typeof payload === 'object' && payload !== null
            ? { ...payload, value: '(left out)' }
            : action === 'secret'
              ? '(left out)'
              : (payload ?? text.slice(0, 200));
        yield* writeJsonAtomicEffect(join(backup, `${filename}.json`), kept, { mode: 0o600 });
        yield* Effect.promise(() =>
          takeOld(host, a.id, home, filename, text, (r, legacy) => m.request(a.id, r, legacy)),
        );
        requests.remove(filename);
      }
    }
  });

// The job still running first: the host queue runs one at a time, oldest first, as the Python watcher did, so what was
// queued behind it never starts agentctl beside it.
const STEPS: [string, (m: Migrator) => Effect.Effect<void, FsError>][] = [
  ['running-jobs', runningJobs],
  ['manage-queue', manageQueue],
  ['hub-requests', hubRequests],
  ['agent-requests', agentRequests],
];

// Runs every step not done yet; returns the ones it ran.
export const migrate = (m: Migrator): Effect.Effect<string[], FsError> =>
  Effect.gen(function* migrating() {
    const record = done(m.host);
    const ran: string[] = [];
    for (const [step, run] of STEPS) {
      if (record[step]) continue;
      yield* run(m);
      record[step] = Date.now();
      yield* mkdir(m.host.paths.watch, { recursive: true });
      yield* writeJsonAtomicEffect(recordPath(m.host), record);
      ran.push(step);
    }
    return ran;
  });
