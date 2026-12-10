// What the running instance says about itself (running.json) and its log, both in the config folder: how `status`,
// `stop` and a starting CLI learn about the background process.
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { z } from 'zod';
import { appendLine, readJson, trimLines, writeJsonAtomic } from '@agentlab/platform/files';
import { configDir, logFile, stateFile } from '@/core/utils/paths.ts';

export const RunningSchema = z.object({
  pid: z.int(),
  startedAt: z.number(),
  phase: z.enum(['starting', 'up', 'failed']),
  address: z.string().default(''), // the connector address (the hub's relay), once checked
  tunnel: z.string().default(''), // the quick tunnel it reports to the hub now
  error: z.string().default(''), // why it could not start
  check: z.object({ ok: z.boolean(), why: z.string(), at: z.number() }).nullable().default(null),
});
export type Running = z.infer<typeof RunningSchema>;

export function readRunning(dir = configDir()): Running | undefined {
  try {
    return readJson(stateFile(dir), RunningSchema);
  } catch {
    return undefined; // a half-written or old file reads as nothing running
  }
}

export function writeRunning(r: Running, dir = configDir()): void {
  writeJsonAtomic(stateFile(dir), r, { mode: 0o600 });
}

export function clearRunning(dir = configDir(), pid = process.pid): void {
  if (readRunning(dir)?.pid === pid) rmSync(stateFile(dir), { force: true });
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

// The instance running now, if one is: its file names a process that is still there.
export function current(dir = configDir()): Running | undefined {
  const r = readRunning(dir);
  return r && alive(r.pid) ? r : undefined;
}

const KEEP = 2000;
let written = 0;

// The log is rotated by keeping its last lines: checked on the first line and every 200th after.
export function log(line: string, dir = configDir()): void {
  if (!existsSync(dir)) return;
  const file = logFile(dir);
  appendLine(file, `${new Date().toISOString()} ${line}`);
  if (written++ % 200 === 0) trimLines(file, KEEP, KEEP * 2);
}

export function lastLines(count: number, dir = configDir()): string[] {
  try {
    return readFileSync(logFile(dir), 'utf8').split('\n').filter(Boolean).slice(-count);
  } catch {
    return [];
  }
}
