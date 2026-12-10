// Learned memory peaks per job signature (<data>/hub/throttle/peaks.json: {signature: [MB, ...]}, the last few runs).
// This is the file's only owner: the broker learns and estimates through it.
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileAtomic } from '@agentlab/platform/files';
import { pyDumps } from '@agentlab/platform/utils/json';
import { Context, Effect, Layer } from 'effect';
import { HostContext } from '@/entry/host/context.ts';
import { DEFAULT_MB, DEFAULT_OTHER_MB, PEAK_HISTORY, PEAK_MARGIN } from '@/features/throttle/utils/settings.ts';

export class Peaks {
  readonly history: Record<string, number[]>;
  private readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
    let loaded: unknown;
    try {
      loaded = JSON.parse(readFileSync(join(dir, 'peaks.json'), 'utf8'));
    } catch {
      loaded = {};
    }
    this.history = {};
    if (typeof loaded === 'object' && loaded !== null) {
      for (const [k, v] of Object.entries(loaded)) {
        if (Array.isArray(v)) this.history[k] = v.filter((n): n is number => typeof n === 'number');
      }
    }
  }

  known(signature: string): boolean {
    return signature in this.history;
  }

  estimateMb(signature: string, tool: string): number {
    const seen = this.history[signature];
    if (seen?.length) return Math.round(Math.max(...seen) * PEAK_MARGIN);
    return DEFAULT_MB[tool] ?? DEFAULT_OTHER_MB;
  }

  record(signature: string, peakMb: number): void {
    this.history[signature] = [...(this.history[signature] ?? []), peakMb].slice(-PEAK_HISTORY);
    mkdirSync(this.dir, { recursive: true });
    // the bytes the Python host wrote
    writeFileAtomic(join(this.dir, 'peaks.json'), pyDumps(this.history, { indent: 1, sortKeys: true }));
  }
}

export class ThrottleRepository extends Context.Service<ThrottleRepository, { readonly peaks: Peaks }>()(
  'agentlab/throttle/ThrottleRepository',
) {
  static readonly layer: Layer.Layer<ThrottleRepository, never, HostContext> = Layer.effect(
    ThrottleRepository,
    Effect.gen(function* make() {
      const host = yield* HostContext;
      return ThrottleRepository.of({ peaks: new Peaks(host.paths.throttle) });
    }),
  );
}
