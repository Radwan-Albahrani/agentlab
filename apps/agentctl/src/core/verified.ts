// What a run found in order, and with which inputs: a later run that sees the same inputs does not look again, for
// a day at most, so each full check still runs daily and whenever one of its inputs changes.
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Cluster } from './config.ts';
import { clock, loadObject, readText, writeAtomic } from './util.ts';

export const MAX_AGE_S = 24 * 3600;
export const BOOT_ID = '/proc/sys/kernel/random/boot_id';

// A hash over `parts`, and the boot they were seen in: a reboot loses the firewall, the networks and the tasks.
export function keyOf(...parts: unknown[]): string {
  return createHash('sha256')
    .update(JSON.stringify([readText(BOOT_ID)?.trim() ?? '', ...parts]))
    .digest('hex')
    .slice(0, 32);
}

function path(cfg: Cluster, name: string): string {
  return join(cfg.data, 'state', 'verified', `${name}.json`);
}

// Whether a run recorded `key` under `name` less than MAX_AGE_S ago.
export function fresh(cfg: Cluster, name: string, key: string, now: number = clock.now()): boolean {
  const got = loadObject(path(cfg, name));
  return got['key'] === key && now - Number(got['at'] ?? 0) < MAX_AGE_S;
}

export function record(cfg: Cluster, name: string, key: string, now: number = clock.now()): void {
  mkdirSync(join(cfg.data, 'state', 'verified'), { recursive: true });
  writeAtomic(path(cfg, name), `${JSON.stringify({ key, at: now })}\n`);
}
