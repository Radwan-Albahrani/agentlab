// The first start after the Python companion: what was in flight there becomes jobs, once. companion.db's rows, the
// secrets, the GOWA session, Telegram's offset (tg:*) and WhatsApp's rows (wa:*) are read as Python left them and need
// no step. Each step runs once (a meta row), after a copy of companion.db in <data>/.pre-ts/<step>/, and is written
// to be safe to run again should it stop half way (every job it queues has a deterministic id).
import { join } from 'node:path';
import { COMP, DATA, log } from '../entry/companion/config.ts';
import * as asks from '../entry/companion/asks.ts';
import { outbox } from '../features/outbox/index.ts';
import { reviewing as reviews } from '../features/reviews/index.ts';
import { tasking as tasks } from '../features/tasks/index.ts';

export interface Step {
  name: string;
  run: () => Promise<number>; // -> how many items it carried over
}

export const STEPS: readonly Step[] = [
  { name: 'ts-review-queue', run: () => reviews.migrateQueued() },
  { name: 'ts-turns', run: async () => (await tasks.migrateTurns()).length },
  { name: 'ts-outbox', run: async () => (await outbox.migrateUnsent()).length },
  { name: 'ts-hub-asks', run: () => asks.migrateAsks() },
];

export function backupDir(step: string): string {
  return join(DATA, '.pre-ts', step);
}

// Every step not done yet, in order; a step that fails stops the start (the next start tries it again).
export async function migrate(steps: readonly Step[] = STEPS): Promise<string[]> {
  const ran: string[] = [];
  for (const step of steps) {
    if (COMP.done(step.name)) continue;
    COMP.backupTo(join(backupDir(step.name), 'companion.db'));
    const n = await step.run();
    COMP.markDone(step.name, String(n));
    log.info(`migrated ${step.name}: ${n}`);
    ran.push(step.name);
  }
  return ran;
}
