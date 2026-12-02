// The first start of the TypeScript host carries over what the Python watcher left in flight, once: the admin's queued
// jobs (jobs/queue/*.json) and the ones running in their units, the hub's pending button presses (requests/), and the
// agents' requests in the old <action>~companion~<name> form, each answered in that old form. Every step is recorded in
// <watch>/.migrations.json when done (a second start skips it), backs up what it takes in <watch>/.pre-ts/<step>/, and
// removes an input only once its job is in the queue.
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { COMPANION_NAME, CHAT_APPS } from '@agentlab/cluster';
import { Manage } from '@agentlab/contracts/host';
import { writeJsonAtomic } from '@agentlab/files';
import { SafeFolder } from '@agentlab/files/safe';
import { newRequestId, Request, REQUESTS_DIR } from '@agentlab/requests';
import type { Queue } from 'bullmq';
import type { Host, JobRef } from './context.ts';
import { manageJob } from './jobs/defs.ts';
import { logPath, type UnitRun } from './jobs/units.ts';
import { knownContainer } from './api/server.ts';
import { take, writeResult } from './watch/agent-requests.ts';
import { startScan } from './watch/storage.ts';

const OLD_JOB = /^\d{10}-[0-9a-f]{8}$/;
const OLD_REQUEST = /^(create|remove|connect|disconnect|secret|settings|restart|stop|start)~companion~(.+)$/;
const MAX_PAYLOAD = 64 * 1024;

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

function backupDir(host: Host, step: string): string {
  const dir = join(host.paths.watch, '.pre-ts', step);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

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

async function addManage(
  m: Migrator,
  id: string,
  op: string,
  args: Record<string, unknown>,
  by: string,
  run?: UnitRun,
): Promise<void> {
  const jobId = `manage-${id}`;
  if (await m.hostQueue.getJob(jobId)) return;
  if (op === 'storage.convert') {
    // the conversion job starts it, or follows the one under way
    await m.host.enqueue.convert(str(args['disk']), by);
    return;
  }
  const job = manageOf(op, args);
  // a job that doesn't fit is still added: its worker fails it at once with why, so it shows instead of vanishing
  const data = job ? { job, by, ...(run ? { run } : {}) } : { job: { op, ...args }, by };
  await m.hostQueue.add(manageJob.name, data, { ...manageJob.options, jobId });
}

// jobs/queue/<id>.json -> manage jobs, oldest first.
async function manageQueue(m: Migrator): Promise<void> {
  const dir = join(m.host.paths.watch, 'jobs', 'queue');
  if (!existsSync(dir)) return;
  const backup = backupDir(m.host, 'manage-queue');
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith('.json')) continue; // the hub's <id>.json.tmp, never finished
    const path = join(dir, name);
    copyFileSync(path, join(backup, name));
    let raw: { id?: unknown; op?: unknown; args?: unknown; by?: unknown } = {};
    try {
      raw = JSON.parse(readFileSync(path, 'utf8')) as typeof raw;
    } catch {
      raw = {};
    }
    const id = str(raw.id);
    if (OLD_JOB.test(id)) {
      const args = typeof raw.args === 'object' && raw.args !== null ? (raw.args as Record<string, unknown>) : {};
      await addManage(m, id, str(raw.op), args, str(raw.by));
      if (!(await m.hostQueue.getJob(`manage-${id}`)) && str(raw.op) !== 'storage.convert') continue; // kept for the next start
    }
    rmSync(path, { force: true });
  }
}

// jobs/<id>.json still running in its unit -> a manage job that follows that unit to its end.
async function runningJobs(m: Migrator): Promise<void> {
  const dir = join(m.host.paths.watch, 'jobs');
  if (!existsSync(dir)) return;
  const backup = backupDir(m.host, 'running-jobs');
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
    copyFileSync(join(dir, name), join(backup, name));
    const run: UnitRun = {
      unit: `agentlab-job-${id}`,
      rc: join(dir, `${id}.rc`),
      log: join(dir, `${id}.log`),
      from: 0,
      startedAt: typeof job.started === 'number' ? job.started : 0,
    };
    // the hub reads a job's log by its job id
    const link = logPath(m.host, `manage-${id}`);
    if (!existsSync(link) && existsSync(run.log)) symlinkSync(run.log, link);
    const args = typeof job.args === 'object' && job.args !== null ? (job.args as Record<string, unknown>) : {};
    await addManage(m, id, str(job.op), args, str(job.by), run);
  }
}

// requests/<action>~<target>: the hub's buttons pressed just before the update.
async function hubRequests(m: Migrator): Promise<void> {
  const { host } = m;
  const dir = join(host.paths.watch, 'requests');
  if (!existsSync(dir)) return;
  const names = readdirSync(dir).sort();
  writeJsonAtomic(join(backupDir(host, 'hub-requests'), 'names.json'), names);
  for (const name of names) {
    const [action = '', ...rest] = name.split('~');
    const target = rest.join('~');
    const parts = target.split('~');
    const companion = parts[0] === 'companion' && COMPANION_NAME.test(parts[1] ?? '') ? (parts[1] ?? '') : '';
    const known = companion && host.cluster().companions.some((c) => c.name === companion);
    if (action === 'rescan') await startScan(host);
    else if (action === 'cleanup') await host.enqueue.janitor('from the hub');
    else if (action === 'restart' && knownContainer(host, target, false)) await host.run(['docker', 'restart', target]);
    else if (action === 'deploy' && /^agentlab-[a-z0-9-]+$/.test(target))
      await host.enqueue.manage({ op: 'stack.deploy', stack: target }, 'hub');
    else if (action === 'remove' && known && parts.length === 2)
      await host.enqueue.manage({ op: 'companion.remove', companion }, 'hub');
    else if ((action === 'connect' || action === 'disconnect') && known && parts.length === 3) {
      const app = CHAT_APPS.find((a) => a === parts[2]);
      if (app) await host.enqueue.manage({ op: `companion.${action}`, companion, app }, 'hub');
    }
    rmSync(join(dir, name), { force: true }); // logs~: the hub asks again, now through the API
  }
}

// An old request file's action and JSON body as a request of the new form; [request] or [undefined, why].
export function requestOf(action: string, name: string, payload: unknown, at: number): [Request | undefined, string] {
  const body =
    typeof payload === 'object' && payload !== null && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : undefined;
  if (['create', 'connect', 'disconnect', 'secret', 'settings'].includes(action) && !body) {
    return [undefined, 'this request needs a JSON object in the file'];
  }
  const base = { id: newRequestId(), companion: name, at };
  const b = body ?? {};
  const fields: Record<string, unknown> =
    action === 'create'
      ? { displayName: str(b['display_name']) || name, apps: b['apps'] ?? ['slack'] }
      : action === 'connect' || action === 'disconnect'
        ? { app: b['app'] }
        : action === 'secret'
          ? { key: b['key'], value: b['value'] }
          : action === 'settings'
            ? { settings: b }
            : {};
  const checked = Request.safeParse({ ...base, action, ...fields });
  if (checked.success) return [checked.data, ''];
  if (action === 'create')
    return [undefined, `apps must be a list of ${CHAT_APPS.join(', ')}, each once (the first is its home app)`];
  if (action === 'connect' || action === 'disconnect') return [undefined, `app must be one of ${CHAT_APPS.join(', ')}`];
  if (action === 'secret') return [undefined, 'the secret value must be a non-empty string'];
  return [undefined, 'the request does not fit'];
}

// Each agent's old-form request files -> answered at once (secret, settings) or request jobs answered in the old form.
async function agentRequests(m: Migrator): Promise<void> {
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
    const backup = join(backupDir(host, 'agent-requests'), a.id);
    for (const filename of requests.names()) {
      const match = OLD_REQUEST.exec(filename);
      if (!match || !requests.isFile(filename)) continue;
      const [, action = '', name = ''] = match;
      const text = requests.read(filename, MAX_PAYLOAD + 1) ?? '';
      let payload: unknown = {};
      if (text.trim()) {
        try {
          payload = JSON.parse(text);
        } catch {
          payload = undefined;
        }
      }
      // the backup never holds a secret's value
      mkdirSync(backup, { recursive: true, mode: 0o700 });
      const kept =
        action === 'secret' && typeof payload === 'object' && payload !== null
          ? { ...payload, value: '(left out)' }
          : payload;
      writeJsonAtomic(join(backup, `${filename}.json`), kept ?? text.slice(0, 200), { mode: 0o600 });
      const shown = { id: '', action, companion: name };
      if (!COMPANION_NAME.test(name)) {
        writeResult(
          home,
          shown,
          [false, `'${name.slice(0, 40)}' is no companion name: 2-30 lowercase letters, digits and dashes`],
          filename,
        );
      } else if (text.length > MAX_PAYLOAD) {
        writeResult(home, shown, [false, `the request is larger than ${MAX_PAYLOAD / 1024} KB`], filename);
      } else {
        const [request, why] = requestOf(action, name, payload, Date.now());
        if (!request) writeResult(home, shown, [false, why], filename);
        else await take(host, a.id, home, request, (r) => m.request(a.id, r, filename), filename);
      }
      requests.remove(filename);
    }
  }
}

const STEPS: [string, (m: Migrator) => Promise<void>][] = [
  ['manage-queue', manageQueue],
  ['running-jobs', runningJobs],
  ['hub-requests', hubRequests],
  ['agent-requests', agentRequests],
];

// Runs every step not done yet; returns the ones it ran.
export async function migrate(m: Migrator): Promise<string[]> {
  const record = done(m.host);
  const ran: string[] = [];
  for (const [step, run] of STEPS) {
    if (record[step]) continue;
    await run(m);
    record[step] = Date.now();
    mkdirSync(m.host.paths.watch, { recursive: true });
    writeJsonAtomic(recordPath(m.host), record);
    ran.push(step);
  }
  return ran;
}
