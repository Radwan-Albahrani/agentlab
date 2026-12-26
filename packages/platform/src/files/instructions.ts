// Where the cluster keeps "Instructions for everyone": <data>/state holds it (backed up), and a copy under rendered/ is
// what every agent mounts read-only and the hub reads.
import { INSTRUCTIONS_FILE, INSTRUCTIONS_MAX, tidyInstructions } from '@agentlab/core/instructions-rules';
import { Effect } from 'effect';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { FsError } from '../io/errors.ts';
import { failed } from './fs.ts';
import { writeFileAtomicEffect } from './index.ts';

export const RENDERED_DIR = 'instructions'; // under <data>/rendered
export const sourceFile = (data: string): string => join(data, 'state', INSTRUCTIONS_FILE);
export const sharedFile = (rendered: string): string => join(rendered, RENDERED_DIR, INSTRUCTIONS_FILE);

// The file's text; '' when there is none yet.
export function readInstructions(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
}

// Which text someone was looking at, so a save over a newer one is refused.
export const revisionOf = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 16);

export const tooLong = (text: string): string | null =>
  tidyInstructions(text).length > INSTRUCTIONS_MAX
    ? `The instructions are at most ${INSTRUCTIONS_MAX.toLocaleString('en-US')} characters.`
    : null;

// Writes both copies -> the text as kept. All synchronous, so whoever runs it can't be overtaken halfway.
export const saveInstructions = (data: string, text: string): Effect.Effect<string, FsError> =>
  Effect.gen(function* saving() {
    const kept = tidyInstructions(text);
    for (const path of [sourceFile(data), sharedFile(join(data, 'rendered'))]) {
      yield* Effect.try({
        try: () => {
          mkdirSync(dirname(path), { recursive: true });
        },
        catch: failed('write', path),
      });
      yield* writeFileAtomicEffect(path, kept);
      // the agents' own user reads it, whatever the umask
      yield* Effect.try({
        try: () => {
          chmodSync(path, 0o644);
        },
        catch: failed('write', path),
      });
    }
    return kept;
  });
