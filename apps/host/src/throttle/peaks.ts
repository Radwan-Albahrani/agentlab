// Learned memory peaks per job signature (<data>/hub/throttle/peaks.json: {signature: [MB, ...]}, the last few runs).
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileAtomic } from '@agentlab/platform/files';
import { DEFAULT_MB, DEFAULT_OTHER_MB, PEAK_HISTORY, PEAK_MARGIN } from './settings.ts';

// Python's json.dumps(indent=1, sort_keys=True): the file stays byte for byte what it was.
function dumps(history: Record<string, number[]>): string {
  const keys = Object.keys(history).sort();
  if (!keys.length) return '{}';
  const rows = keys.map((k) => {
    const list = history[k] ?? [];
    const body = list.length ? `[\n${list.map((n) => `  ${n}`).join(',\n')}\n ]` : '[]';
    return ` ${JSON.stringify(k)}: ${body}`;
  });
  return `{\n${rows.join(',\n')}\n}`;
}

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
    writeFileAtomic(join(this.dir, 'peaks.json'), dumps(this.history));
  }
}
