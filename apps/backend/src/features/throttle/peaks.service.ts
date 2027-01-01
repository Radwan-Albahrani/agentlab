// What each job signature was measured to use, the last few runs: memory peaks (<data>/hub/throttle/peaks.json:
// {signature: [MB, ...]}), processor cores (cores.json) and how long it ran (times.json, ms), both the same shape. This
// is the files' only owner: the broker learns and estimates through it.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileAtomicEffect } from '@agentlab/platform/files';
import { mkdir } from '@agentlab/platform/files/fs';
import type { FsError } from '@agentlab/platform/io/errors';
import { pyDumps } from '@agentlab/platform/utils/json';
import { Context, Effect, Layer } from 'effect';
import { HostContext } from '@/core/host-context.ts';
import { DEFAULT_CORES, DEFAULT_MB, DEFAULT_OTHER_MB, PEAK_MARGIN, QUICK_MS, UNTIMED_MS } from './utils/settings.ts';
import { Runs, type Measured } from './utils/runs.ts';

interface Peaks {
  readonly known: (signature: string) => Effect.Effect<boolean>;
  readonly estimateMb: (signature: string, tool: string) => Effect.Effect<number>;
  readonly record: (signature: string, peakMb: number) => Effect.Effect<void, FsError>;
  readonly estimateCores: (signature: string) => Effect.Effect<number>;
  readonly recordCores: (signature: string, cores: number) => Effect.Effect<void, FsError>;
  readonly quick: (signature: string) => Effect.Effect<boolean>; // most of its last runs ended within QUICK_MS
  readonly usualMs: (signature: string) => Effect.Effect<number>; // the middle of its last runs
  readonly recordTime: (signature: string, ms: number) => Effect.Effect<void, FsError>;
}

export class ThrottlePeaksService extends Context.Service<ThrottlePeaksService, Peaks>()(
  'agentlab/throttle/ThrottlePeaksService',
) {
  // Over the files in `dir`, read now.
  static make(dir: string): Peaks {
    // none when the file is missing or unreadable
    const load = (file: string): Measured => {
      let loaded: unknown;
      try {
        loaded = JSON.parse(readFileSync(join(dir, file), 'utf8'));
      } catch {
        loaded = {};
      }
      const measured: Measured = {};
      if (typeof loaded === 'object' && loaded !== null) {
        for (const [k, v] of Object.entries(loaded)) {
          if (Array.isArray(v)) measured[k] = v.filter((n): n is number => typeof n === 'number');
        }
      }
      return measured;
    };
    const history = new Runs(load('peaks.json'));
    const cores = new Runs(load('cores.json'));
    const times = new Runs(load('times.json'));
    const keep = (file: string, into: Runs, signature: string, value: number) =>
      Effect.suspend(() => {
        into.add(signature, value);
        // the bytes the Python host wrote
        return Effect.andThen(
          mkdir(dir, { recursive: true }),
          writeFileAtomicEffect(join(dir, file), pyDumps(into.measured, { indent: 1, sortKeys: true })),
        );
      });
    return {
      known: (signature) => Effect.sync(() => history.of(signature).length > 0),
      estimateMb: (signature, tool) =>
        Effect.sync(() => {
          const seen = history.of(signature);
          if (seen.length) return Math.round(Math.max(...seen) * PEAK_MARGIN);
          return DEFAULT_MB[tool] ?? DEFAULT_OTHER_MB;
        }),
      record: (signature, peakMb) => keep('peaks.json', history, signature, peakMb),
      // the most it was seen to use: a run that had to share the processors shows too little
      estimateCores: (signature) =>
        Effect.sync(() => {
          const used = cores.of(signature);
          return used.length ? Math.max(...used) : DEFAULT_CORES;
        }),
      recordCores: (signature, used) => keep('cores.json', cores, signature, used),
      quick: (signature) =>
        Effect.sync(() => {
          const ran = times.of(signature);
          return ran.filter((ms) => ms <= QUICK_MS).length > ran.length / 2;
        }),
      usualMs: (signature) =>
        Effect.sync(() => {
          const ran = times.of(signature).toSorted((a, b) => a - b);
          return ran[Math.floor(ran.length / 2)] ?? UNTIMED_MS;
        }),
      recordTime: (signature, ms) => keep('times.json', times, signature, ms),
    };
  }

  static readonly layer: Layer.Layer<ThrottlePeaksService, never, HostContext> = Layer.effect(
    this,
    Effect.map(Effect.service(HostContext), (host) => this.of(this.make(host.paths.throttle))),
  );
}
