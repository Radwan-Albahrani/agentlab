// What the first start of the TypeScript tools changes in the agent's home, once. Everything else these tools read
// keeps the Python format as is (t3-update.json, tools-updated, the browser tool's handshake cache, the notes blocks in
// CLAUDE.md and AGENTS.md, Codex's config, the throttle spool, docket-mcp-key), so it needs no step here.
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { readJson, writeJsonAtomicEffect } from '@agentlab/platform/files';
import { mkdir, rm } from '@agentlab/platform/files/fs';
import type { FsError } from '@agentlab/platform/io/errors';
import { logger } from '@agentlab/platform/log';
import { Effect } from 'effect';
import { z } from 'zod';

const log = logger('migrate');

export interface Step<E = never> {
  id: string;
  run: (home: string) => Effect.Effect<void, E>;
}

export const STEPS: Step[] = [
  {
    // `companion test` ran pytest in a virtualenv per companion; it runs `bun test` in the checkout now. A cache:
    // nothing in it is anyone's, so it is removed rather than kept aside.
    id: '0001-drop-python-test-venvs',
    run: (home) =>
      rm(join(home, '.cache', 'companion-test'), { recursive: true, force: true }).pipe(
        // only space is lost when it stays (e.g. a folder root made there): never worth stopping the worker
        Effect.catch((error) =>
          Effect.sync(() => {
            log.warn(`could not remove ~/.cache/companion-test: ${error.message}`);
          }),
        ),
      ),
  },
];

const Done = z.object({ done: z.array(z.string()) });

export function migrationsFile(home: string): string {
  return join(home, '.local', 'state', 'agent', 'tools', '.migrations.json');
}

// Runs the steps not yet done, recording each as it finishes -> the ids it ran.
export const migrate = <E = never>(
  home: string,
  steps: readonly Step<E>[] = STEPS,
): Effect.Effect<string[], E | FsError> =>
  Effect.gen(function* migrating() {
    const file = migrationsFile(home);
    const done = new Set(existsSync(file) ? (readJson(file, Done)?.done ?? []) : []);
    const ran: string[] = [];
    for (const step of steps) {
      if (done.has(step.id)) continue;
      yield* step.run(home);
      done.add(step.id);
      yield* mkdir(dirname(file), { recursive: true, mode: 0o700 });
      yield* writeJsonAtomicEffect(file, { done: [...done] }, { mode: 0o600 });
      log.info(`migrated: ${step.id}`);
      ran.push(step.id);
    }
    return ran;
  });
