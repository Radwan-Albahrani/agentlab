// The spool handshake between an agent's throttle shim and the host's broker, both ends over one folder interface:
//   shim:   <id>.job (touched while it waits) -> <id>.run (its memory, every second) -> <id>.done (its peak)
//   broker: <id>.go (may start) or <id>.refused (may not, and why), settings.json, broker.alive, status.json
// The broker reaches the agent's folder through SafeFolder (the folder is the agent's); the shim's own end is plainDir.
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { writeJsonAtomic } from '@agentlab/platform/files';
import {
  BROKER_FRESH_S,
  BrokerAlive,
  SpoolDone,
  SpoolJob,
  SpoolRefused,
  SpoolRun,
  SpoolSettings,
  spoolFiles,
} from '@agentlab/platform/requests/spool';
import type { z } from 'zod';
import type { ThrottleJob } from './scheduler.ts';
import { ALIVE_EVERY_S, MAX_WAIT_S } from './settings.ts';

// What both ends do to the folder; SafeFolder is one, plainDir the other.
export interface SpoolDir {
  read(name: string): string | undefined;
  readJson(name: string): unknown; // undefined when missing or not JSON
  writeJsonFile(name: string, value: unknown): void;
  names(suffix: string): string[];
  mtime(name: string): number; // seconds since the epoch, 0 when missing
  exists(name: string): boolean;
  remove(name: string): void;
}

// The shim's end: the agent's own folder, written whole or not at all.
export function plainDir(path: string): SpoolDir {
  const at = (name: string): string => join(path, name);
  const read = (name: string): string | undefined => {
    try {
      return readFileSync(at(name), 'utf8');
    } catch {
      return undefined;
    }
  };
  return {
    read,
    readJson: (name) => {
      try {
        return JSON.parse(read(name) ?? '') as unknown;
      } catch {
        return undefined;
      }
    },
    writeJsonFile: (name, value) => {
      writeJsonAtomic(at(name), value);
    },
    names: (suffix) => {
      try {
        return readdirSync(path)
          .filter((n) => n.endsWith(suffix))
          .sort();
      } catch {
        return [];
      }
    },
    mtime: (name) => {
      try {
        return statSync(at(name)).mtimeMs / 1000;
      } catch {
        return 0;
      }
    },
    exists: (name) => existsSync(at(name)),
    remove: (name) => {
      rmSync(at(name), { force: true });
    },
  };
}

function load<S extends z.ZodType>(dir: SpoolDir, name: string, schema: S): z.output<S> | undefined {
  const parsed = schema.safeParse(dir.readJson(name));
  return parsed.success ? parsed.data : undefined;
}

// Every write here is fsynced and the broker ticks twice a second for every agent, so a file is rewritten only when
// what it says changes; broker.alive only once it is ALIVE_EVERY_S old, well inside the shim's BROKER_FRESH_S.
function writeIfChanged(dir: SpoolDir, name: string, value: unknown): void {
  if (dir.read(name) !== JSON.stringify(value)) dir.writeJsonFile(name, value);
}

// The shim's end.

export const brokerAlive = (dir: SpoolDir, now: number): boolean =>
  now - (load(dir, spoolFiles.alive, BrokerAlive)?.at ?? 0) < BROKER_FRESH_S;

// How long to wait for a go before running anyway: the broker's setting, else MAX_WAIT_S.
export const maxWaitS = (dir: SpoolDir): number =>
  load(dir, spoolFiles.settings, SpoolSettings)?.max_wait_s ?? MAX_WAIT_S;

export const post = (dir: SpoolDir, id: string, job: SpoolJob): void => {
  dir.writeJsonFile(spoolFiles.job(id), job);
};

// The broker has answered: the job may start, or may not.
export const answered = (dir: SpoolDir, id: string): boolean =>
  dir.exists(spoolFiles.go(id)) || dir.exists(spoolFiles.refused(id));

export const running = (dir: SpoolDir, id: string, rssMb: number): void => {
  dir.writeJsonFile(spoolFiles.run(id), { rss_mb: rssMb });
};

// Its peak for the broker to learn (null for tools whose work runs in a daemon, such as docker); the job's files go.
export function done(dir: SpoolDir, id: string, signature: string, peakMb: number | null): void {
  dir.writeJsonFile(spoolFiles.done(id), { signature, peak_mb: peakMb });
  for (const name of [spoolFiles.job, spoolFiles.go, spoolFiles.run]) dir.remove(name(id));
}

// Why the broker refused the job (the disk budget is full), its files cleared; undefined when it was not refused.
export function refusedWhy(dir: SpoolDir, id: string): string | undefined {
  const refused = load(dir, spoolFiles.refused(id), SpoolRefused);
  if (refused === undefined) return undefined;
  for (const name of [spoolFiles.job, spoolFiles.refused]) dir.remove(name(id));
  return refused.reason;
}

// The broker's end.

export function prepare(dir: SpoolDir, now = Date.now() / 1000): void {
  writeIfChanged(dir, spoolFiles.settings, { max_wait_s: MAX_WAIT_S });
  const alive = BrokerAlive.safeParse(dir.readJson(spoolFiles.alive));
  if (!alive.success || now - alive.data.at >= ALIVE_EVERY_S || alive.data.at > now)
    dir.writeJsonFile(spoolFiles.alive, { at: now });
}

// The agent's jobs; one counts as running once admitted, or started on its own after the max wait.
export function jobs(dir: SpoolDir, agent: string): ThrottleJob[] {
  const out: ThrottleJob[] = [];
  for (const name of dir.names('.job')) {
    const meta = SpoolJob.safeParse(dir.readJson(name));
    if (!meta.success) continue;
    const id = name.slice(0, -'.job'.length);
    const runRaw = dir.readJson(spoolFiles.run(id));
    const run = SpoolRun.safeParse(runRaw);
    const seen = Math.max(dir.mtime(name), runRaw !== undefined ? dir.mtime(spoolFiles.run(id)) : 0);
    out.push({
      agent,
      id,
      signature: meta.data.signature,
      tool: meta.data.tool,
      label: meta.data.label,
      created: meta.data.created,
      seen,
      admitted: runRaw !== undefined || dir.exists(spoolFiles.go(id)),
      rssMb: run.success ? Math.trunc(run.data.rss_mb ?? 0) : 0,
      estimateMb: 0,
      known: false,
    });
  }
  return out;
}

// [signature, peak MB or undefined] of ended jobs; their records are consumed.
export function finished(dir: SpoolDir): [string, number | undefined][] {
  const out: [string, number | undefined][] = [];
  for (const name of dir.names('.done')) {
    const record = SpoolDone.safeParse(dir.readJson(name));
    dir.remove(name);
    if (record.success)
      out.push([
        record.data.signature,
        record.data.peak_mb === null || record.data.peak_mb === undefined ? undefined : Math.trunc(record.data.peak_mb),
      ]);
  }
  return out;
}

export function admit(dir: SpoolDir, job: ThrottleJob): void {
  dir.writeJsonFile(spoolFiles.go(job.id), { estimate_mb: job.estimateMb });
}

// The job may not start, and why: its shim says so and fails.
export function refuse(dir: SpoolDir, job: ThrottleJob, reason: string): void {
  writeIfChanged(dir, spoolFiles.refused(job.id), { reason });
}

export function forget(dir: SpoolDir, job: ThrottleJob): void {
  for (const name of [spoolFiles.job, spoolFiles.go, spoolFiles.run, spoolFiles.refused]) dir.remove(name(job.id));
}

export function publishStatus(dir: SpoolDir, agentJobs: readonly ThrottleJob[]): void {
  const ordered = [...agentJobs].sort((a, b) => a.created - b.created);
  writeIfChanged(dir, spoolFiles.status, {
    running: ordered.filter((j) => j.admitted).map((j) => j.label),
    waiting: ordered.filter((j) => !j.admitted).map((j) => j.label),
  });
}
