// Helpers from conftest.py the routing/asks/mirror suites use.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { COMP } from '#companion/src/config.ts';
import { dropT3Fixture, t3Fixture, type T3Database } from '#companion/src/db/fixtures.ts';
import * as t3 from '#companion/src/t3.ts';

// T3's database as the companion reads it, empty (conftest's t3_rows): a handle to add rows with. Close it with
// noT3Rows() after the test.
export function t3Rows(): T3Database {
  mkdirSync(dirname(t3.dbPath()), { recursive: true });
  return t3Fixture(t3.dbPath());
}

export function noT3Rows(): void {
  dropT3Fixture(t3.dbPath());
}

// A Python companion's asks/<name>.json, as the hub wrote it (migration fixtures).
export function pythonAsk(name: string, ask: unknown, dir = join(COMP.dir, 'asks')): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), typeof ask === 'string' ? ask : JSON.stringify(ask));
}

// Every fake person's name and picture known (Slack's transport reads users.info in the background, so a first
// name() would be the id); Python's users_info answered at once.
export async function knowPeople(): Promise<void> {
  const { NAMES } = await import('@agentlab/platform/chat/slack/fake');
  const { slack } = await import('./harness.ts');
  for (const uid of Object.keys(NAMES)) slack?.name(uid);
  await Bun.sleep(1);
}
