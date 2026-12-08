// agentctl as a job runs it: in a transient systemd unit of its own, so a watcher restart, an update of the host app or
// a crash never cuts it off. The job keeps where its run is (unit, log, exit-code file) in its data, so a job picked up
// again after its worker died follows the same run instead of starting a second one.
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { CancelledError, idle, ReleasedError } from '@agentlab/platform/queue';
import type { Job } from 'bullmq';
import { z } from 'zod';
import type { Host } from '../../../../host/utils/context.ts';
import { unitActive } from '../../../../host/utils/run.ts';
import { now } from '../../../../host/utils/watch-folder.ts';

export const LOST_AFTER_S = 15; // a unit gone this long after its start with no exit code
const RUN_AND_KEEP_EXIT = '"$@"; echo $? > "$0"'; // sh -c: run agentctl, then write its exit code to the file in $0

// A run under way, kept in the job's data.
export const UnitRun = z.object({
  unit: z.string(),
  rc: z.string(), // the file its exit code lands in
  log: z.string(),
  from: z.number(), // where this run's output starts in the log (a job's tries share one log)
  startedAt: z.number(), // seconds
});
export type UnitRun = z.infer<typeof UnitRun>;

export interface Ended {
  code: number;
  output: string; // this run's part of the log
}

export function logPath(host: Host, jobId: string): string {
  return join(host.paths.watch, 'jobs', `${jobId}.log`);
}

export function unitName(jobId: string, attempt: number): string {
  return `agentlab-job-${jobId}-${attempt}`;
}

// What agentctl in a unit needs from the watcher's own environment: a transient unit starts with systemd's, not ours,
// and the Python timers' units named the config (--config) too.
export function agentctlEnv(env: Record<string, string | undefined> = process.env): string[] {
  return ['AGENTLAB_CONFIG', 'AGENTLAB_CLUSTER'].flatMap((k) => (env[k] ? [`--setenv=${k}=${env[k]}`] : []));
}

// Every agentctl run sits in the agents' pool, capped: an update's install or a backup's archive never takes the host.
export const AGENTCTL_LIMITS = ['Slice=agentlab.slice', 'MemoryHigh=3G', 'MemoryMax=4G', 'MemorySwapMax=0'];

// Starts `agentctl <argv>` in its unit (with `props`, systemd properties); throws when systemd-run refused (the job
// tries again later).
export async function startAgentctl(
  host: Host,
  job: Job,
  argv: readonly string[],
  props: readonly string[] = [],
): Promise<UnitRun> {
  const id = job.id ?? '';
  const dir = join(host.paths.watch, 'jobs');
  mkdirSync(dir, { recursive: true });
  const log = logPath(host, id);
  const rc = join(dir, `${id}.rc`);
  rmSync(rc, { force: true });
  appendFileSync(log, ''); // so its size is where this run's output starts
  const from = statSync(log).size;
  appendFileSync(log, `$ agentctl ${argv.join(' ')}\n`);
  const unit = unitName(id, job.attemptsMade + 1);
  await host.run(['systemctl', 'reset-failed', unit]);
  const { code, out } = await host.run([
    'systemd-run',
    '--unit',
    unit,
    '--collect',
    ...agentctlEnv(),
    '-p',
    `StandardOutput=append:${log}`,
    '-p',
    `StandardError=append:${log}`,
    ...[...AGENTCTL_LIMITS, ...props].flatMap((p) => ['-p', p]),
    '/bin/sh',
    '-c',
    RUN_AND_KEEP_EXIT,
    rc,
    host.agentctl,
    ...argv,
  ]);
  if (code !== 0) {
    appendFileSync(log, `could not start: ${out.slice(-300)}\n`);
    throw new Error(`could not start: ${out.slice(-300)}`);
  }
  return { unit, rc, log, from, startedAt: now() };
}

function output(run: UnitRun): string {
  try {
    return readFileSync(run.log).subarray(run.from).toString('utf8');
  } catch {
    return '';
  }
}

// Waits for the run's exit code; throws when the unit went away without one (the host restarted mid-run).
export async function follow(host: Host, run: UnitRun, pollMs = 2000): Promise<Ended> {
  for (;;) {
    if (existsSync(run.rc)) {
      const code = Number(readFileSync(run.rc, 'utf8').trim());
      rmSync(run.rc, { force: true });
      return { code: Number.isInteger(code) ? code : 1, output: output(run) };
    }
    if (!(await unitActive(host.run, run.unit)) && now() - run.startedAt >= LOST_AFTER_S) {
      // the exit code may have landed between the two looks
      if (existsSync(run.rc)) continue;
      throw new Error('stopped without an exit code (did the host restart?); check the log, then try again');
    }
    await idle(pollMs);
  }
}

// One run of agentctl for a job: started, or re-attached to after the job's worker died, then followed to its end.
// The job's data holds the run while it lasts, under `run`.
export async function agentctlRun(
  host: Host,
  job: Job,
  argv: readonly string[],
  pollMs = 2000,
  props: readonly string[] = [],
): Promise<Ended> {
  const kept = UnitRun.safeParse((job.data as { run?: unknown }).run);
  let run: UnitRun;
  if (kept.success) {
    run = kept.data;
  } else {
    run = await startAgentctl(host, job, argv, props);
    await job.updateData({ ...(job.data as object), run });
  }
  let ended: Ended;
  try {
    ended = await follow(host, run, pollMs);
  } catch (error) {
    if (error instanceof ReleasedError) throw error; // a restart: the run goes on, and the job follows it again after
    if (error instanceof CancelledError) await host.run(['systemctl', 'stop', run.unit]);
    await forget(job);
    throw error;
  }
  await forget(job);
  return ended;
}

async function forget(job: Job): Promise<void> {
  const { run: _done, ...rest } = job.data as { run?: unknown };
  await job.updateData(rest);
}

export const DETAIL_LINES = 10; // how many of an error's indented lines a summary keeps

// What's worth showing: agentctl's error with the indented lines it lists under it, else its last warning, else 'Done.'.
export function summary(text: string, ok: boolean): string {
  const raw = text.split('\n');
  for (let i = raw.length - 1; i >= 0; i--) {
    const line = raw[i]?.trim() ?? '';
    if (!line.startsWith('error: ') && !line.startsWith('needs action: ')) continue;
    const details: string[] = [];
    for (const next of raw.slice(i + 1)) {
      if (!/^\s+\S/.test(next)) break;
      details.push(next.trimEnd());
    }
    const kept = details.slice(0, DETAIL_LINES);
    if (details.length > kept.length) kept.push(`  and ${details.length - kept.length} more`);
    return [line.slice(line.indexOf(': ') + 2), ...kept].join('\n');
  }
  const lines = raw.map((l) => l.trim()).filter(Boolean);
  if (ok) {
    const warned = lines.filter((l) => l.startsWith('! ')).map((l) => l.slice(2));
    return warned.at(-1) ?? 'Done.';
  }
  return lines.at(-1) ?? '';
}

// agentctl --json's one object in a run's output: {ok, error, messages, ...}.
export function jsonReply(text: string): { ok: boolean; message: string } | undefined {
  const at = text.indexOf('{');
  if (at < 0) return undefined;
  try {
    const reply = JSON.parse(text.slice(at)) as { ok?: unknown; error?: unknown; messages?: unknown };
    const messages = Array.isArray(reply.messages) ? reply.messages.map(String) : [];
    const error = typeof reply.error === 'string' ? reply.error : '';
    return { ok: reply.ok === true, message: error || messages.join('; ') || 'done' };
  } catch {
    return undefined;
  }
}

// The tail of a job's log, for the hub.
export function logTail(host: Host, jobId: string, bytes: number): string {
  try {
    const all = readFileSync(logPath(host, jobId));
    return all.subarray(Math.max(0, all.length - bytes)).toString('utf8');
  } catch {
    return '';
  }
}

export function writeLog(host: Host, jobId: string, text: string): void {
  mkdirSync(join(host.paths.watch, 'jobs'), { recursive: true });
  writeFileSync(logPath(host, jobId), text);
}
