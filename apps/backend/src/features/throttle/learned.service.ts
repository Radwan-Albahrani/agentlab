// The learned heavy programs' file (<data>/hub/throttle/learned.json), which the owner may edit ("off": true): read
// each round, taught by the memory guard's new kills and the broker's measured runs.
import { readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { writeFileAtomicEffect } from '@agentlab/platform/files';
import { mkdir } from '@agentlab/platform/files/fs';
import type { FsError } from '@agentlab/platform/io/errors';
import { pyDumps } from '@agentlab/platform/utils/json';
import { Context, Effect, Layer } from 'effect';
import { HostContext } from '@/core/host-context.ts';
import { killsOf, memguardLog } from '@/core/utils/memguard-log.ts';
import { expire, FORGET_MS, heard, parseLearned, programOf, type Learned } from './utils/learned.ts';
import { MB } from './utils/throttle-run.ts';

export interface Ran {
  agent: string;
  program: string;
  peakMb: number;
}

interface LearnedPrograms {
  readonly read: Effect.Effect<Learned>;
  // `scopes`: each running agent's cgroup, which says whose a kill was
  readonly round: (
    scopes: ReadonlyMap<string, string>,
    ran: readonly Ran[],
    now: number,
  ) => Effect.Effect<Learned, FsError>;
}

export class ThrottleLearnedService extends Context.Service<ThrottleLearnedService, LearnedPrograms>()(
  'agentlab/throttle/ThrottleLearnedService',
) {
  static make(dir: string, log: string): LearnedPrograms {
    const file = join(dir, 'learned.json');
    let heardAt = ''; // the log and the agents as last read
    const text = (): string => {
      try {
        return readFileSync(file, 'utf8');
      } catch {
        return '';
      }
    };
    // the kills, only when the log or the agents' containers changed since the last look
    const kills = (scopes: ReadonlyMap<string, string>) => {
      try {
        const seen = `${String(statSync(log).mtimeMs)} ${[...scopes.values()].join(' ')}`;
        if (seen === heardAt) return [];
        heardAt = seen;
        return killsOf(readFileSync(log, 'utf8'))[0];
      } catch {
        return []; // nothing was ended yet
      }
    };
    return {
      read: Effect.sync(() => parseLearned(text()) ?? {}),
      round: (scopes, ran, now) =>
        Effect.gen(function* learning() {
          const raw = text();
          const kept = parseLearned(raw);
          const learned = kept ?? {};
          const agents = new Map([...scopes].map(([agent, scope]) => [basename(scope), agent]));
          for (const kill of kills(scopes)) {
            const agent = agents.get(kill.cgroup);
            const program = programOf(kill.command);
            if (agent && program && now - kill.at <= FORGET_MS)
              heard(learned, agent, program, Math.round(kill.bytes / MB), kill.at, true);
          }
          for (const r of ran) heard(learned, r.agent, r.program, r.peakMb, now, false);
          expire(learned, now);
          const next = pyDumps(learned, { indent: 1, sortKeys: true });
          // a file that does not parse is the owner's half-made edit: left as it is
          if (kept && next !== raw && (raw || Object.keys(learned).length)) {
            yield* mkdir(dir, { recursive: true });
            yield* writeFileAtomicEffect(file, next);
          }
          return learned;
        }),
    };
  }

  static readonly layer: Layer.Layer<ThrottleLearnedService, never, HostContext> = Layer.effect(
    this,
    Effect.map(Effect.service(HostContext), (host) =>
      this.of(this.make(host.paths.throttle, memguardLog(host.paths.watch))),
    ),
  );
}
