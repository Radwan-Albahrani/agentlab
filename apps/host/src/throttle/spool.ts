// The broker's side of the spool handshake with each agent's shim (.job -> .go -> .run -> .done). The folder is the
// agent's, so it is only ever touched through SafeFolder.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { ClusterJson } from '@agentlab/platform/cluster';
import { SafeFolder } from '@agentlab/platform/files/safe';
import { BrokerAlive, SPOOL_DIR, SpoolDone, SpoolJob, SpoolRun, spoolFiles } from '@agentlab/platform/requests/spool';
import type { ThrottleJob } from './scheduler.ts';
import { ALIVE_EVERY_S, MAX_WAIT_S } from './settings.ts';

// {agent id: home}, from cluster.json as it is now (new agents join without a restart).
export function homes(cfg: Pick<ClusterJson, 'agents'>): Map<string, string> {
  return new Map(cfg.agents.filter((a) => a.path).map((a) => [a.id, join(a.path, 'home')]));
}

export function present(cfg: Pick<ClusterJson, 'agents'>): Map<string, string> {
  return new Map([...homes(cfg)].filter(([, home]) => existsSync(home)));
}

export function folder(home: string): SafeFolder {
  return new SafeFolder(home, SPOOL_DIR, { create: true });
}

// Every write here is fsynced and the broker ticks twice a second for every agent, so a file is rewritten only when
// what it says changes; broker.alive only once it is ALIVE_EVERY_S old, well inside the shim's BROKER_FRESH_S.
function writeIfChanged(f: SafeFolder, name: string, value: unknown): void {
  const text = JSON.stringify(value);
  if (f.read(name) !== text) f.writeJson(name, value);
}

export function prepare(home: string): void {
  using f = folder(home);
  writeIfChanged(f, spoolFiles.settings, { max_wait_s: MAX_WAIT_S });
  const now = Date.now() / 1000;
  const alive = BrokerAlive.safeParse(f.readJson(spoolFiles.alive));
  if (!alive.success || now - alive.data.at >= ALIVE_EVERY_S || alive.data.at > now)
    f.writeJson(spoolFiles.alive, { at: now });
}

// The agent's jobs; one counts as running once admitted, or started on its own after the max wait.
export function jobs(agent: string, home: string): ThrottleJob[] {
  const out: ThrottleJob[] = [];
  using f = folder(home);
  for (const name of f.names('.job')) {
    const meta = SpoolJob.safeParse(f.readJson(name));
    if (!meta.success) continue;
    const id = name.slice(0, -'.job'.length);
    const runRaw = f.readJson(spoolFiles.run(id));
    const run = SpoolRun.safeParse(runRaw);
    const seen = Math.max(f.mtime(name), runRaw !== undefined ? f.mtime(spoolFiles.run(id)) : 0);
    out.push({
      agent,
      id,
      signature: meta.data.signature,
      tool: meta.data.tool,
      label: meta.data.label,
      created: meta.data.created,
      seen,
      admitted: runRaw !== undefined || f.exists(spoolFiles.go(id)),
      rssMb: run.success ? Math.trunc(run.data.rss_mb ?? 0) : 0,
      estimateMb: 0,
      known: false,
    });
  }
  return out;
}

// [signature, peak MB or undefined] of ended jobs; their records are consumed.
export function finished(home: string): [string, number | undefined][] {
  const out: [string, number | undefined][] = [];
  using f = folder(home);
  for (const name of f.names('.done')) {
    const record = SpoolDone.safeParse(f.readJson(name));
    f.remove(name);
    if (record.success)
      out.push([
        record.data.signature,
        record.data.peak_mb === null || record.data.peak_mb === undefined ? undefined : Math.trunc(record.data.peak_mb),
      ]);
  }
  return out;
}

export function admit(home: string, job: ThrottleJob): void {
  using f = folder(home);
  f.writeJson(spoolFiles.go(job.id), { estimate_mb: job.estimateMb });
}

// The job may not start, and why: its shim says so and fails.
export function refuse(home: string, job: ThrottleJob, reason: string): void {
  using f = folder(home);
  writeIfChanged(f, spoolFiles.refused(job.id), { reason });
}

export function forget(home: string, job: ThrottleJob): void {
  using f = folder(home);
  for (const name of [spoolFiles.job, spoolFiles.go, spoolFiles.run, spoolFiles.refused]) f.remove(name(job.id));
}

export function publishStatus(home: string, agentJobs: readonly ThrottleJob[]): void {
  const ordered = [...agentJobs].sort((a, b) => a.created - b.created);
  using f = folder(home);
  writeIfChanged(f, spoolFiles.status, {
    running: ordered.filter((j) => j.admitted).map((j) => j.label),
    waiting: ordered.filter((j) => !j.admitted).map((j) => j.label),
  });
}
