// What the alert sensors read from files: the host's memory and pressure, the cgroups' stalls, the new lines of the
// autoheal script's log and the tail of the watchdog's (utils/alerts.ts turns the text into readings).
import { closeSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Context, Effect, Layer } from 'effect';
import {
  avg10,
  bytesOf,
  CGROUP_DEPTH,
  limitedOf,
  MEMORY_FILES,
  memoryOf,
  restartsOf,
  TAIL_BYTES,
  type Limited,
  type MemoryFiles,
  type MemorySample,
  type Restart,
  type Stall,
} from './utils/alerts.ts';

export interface AlertsFiles {
  // the host's memory and pressure; null when /proc/meminfo can't be read
  readonly memory: Effect.Effect<MemorySample | null>;
  // every leaf cgroup's stall: a parent's memory.pressure already counts its children's
  readonly stalls: Effect.Effect<Stall[]>;
  // new lines of the autoheal script's log since `offset`; the offset to read from next time
  readonly restarts: (path: string, offset: number) => Effect.Effect<[Restart[], number]>;
  // the last bytes of a file, null when it can't be read
  readonly tail: (path: string, bytes?: number) => Effect.Effect<string | null>;
}

export class AlertsFilesService extends Context.Service<AlertsFilesService, AlertsFiles>()(
  'agentlab/alerts/AlertsFilesService',
) {
  static make(files: MemoryFiles = MEMORY_FILES): AlertsFiles {
    const readText = (path: string): string | null => {
      try {
        return readFileSync(path, 'utf8');
      } catch {
        return null;
      }
    };

    const readStalls = (root: string): Stall[] => {
      const out: Stall[] = [];
      const walk = (path: string, above: Limited | null, depth: number): void => {
        const dir = join(root, path);
        let children: string[];
        try {
          children = readdirSync(dir, { withFileTypes: true })
            .filter((d) => d.isDirectory())
            .map((d) => d.name);
        } catch {
          return;
        }
        const own = path
          ? limitedOf(
              path,
              bytesOf(readText(join(dir, 'memory.current'))),
              () => bytesOf(readText(join(dir, 'memory.max'))),
              () => bytesOf(readText(join(dir, 'memory.high'))),
            )
          : null;
        const cap = own ?? above;
        if (children.length && depth < CGROUP_DEPTH) {
          for (const c of children) walk(path ? `${path}/${c}` : c, cap, depth + 1);
          return;
        }
        const psi = path ? readText(join(dir, 'memory.pressure')) : null;
        if (psi !== null) out.push({ path, some: avg10(psi, 'some'), full: avg10(psi, 'full'), cap });
      };
      walk('', null, 0);
      return out;
    };

    const newRestarts = (path: string, offset: number): [Restart[], number] => {
      let size: number;
      try {
        size = statSync(path).size;
      } catch {
        return [[], 0];
      }
      const from = size < offset ? 0 : offset; // the log was trimmed or replaced
      if (size === from) return [[], from];
      const fd = openSync(path, 'r');
      const buf = Buffer.alloc(size - from);
      try {
        readSync(fd, buf, 0, buf.length, from);
      } finally {
        closeSync(fd);
      }
      const [restarts, used] = restartsOf(buf.toString('utf8'));
      return [restarts, from + used];
    };

    const tail = (path: string, bytes: number): string | null => {
      try {
        const size = statSync(path).size;
        const fd = openSync(path, 'r');
        try {
          const len = Math.min(size, bytes);
          const buf = Buffer.alloc(len);
          readSync(fd, buf, 0, len, size - len);
          return buf.toString('utf8');
        } finally {
          closeSync(fd);
        }
      } catch {
        return null;
      }
    };

    return {
      memory: Effect.sync(() => memoryOf(readText(files.meminfo), readText(files.pressure) ?? '')),
      stalls: Effect.sync(() => readStalls(files.cgroup)),
      restarts: (path, offset) => Effect.sync(() => newRestarts(path, offset)),
      tail: (path, bytes = TAIL_BYTES) => Effect.sync(() => tail(path, bytes)),
    };
  }

  // Over the host's own files, or those a test points it at.
  static layer(files: MemoryFiles = MEMORY_FILES): Layer.Layer<AlertsFilesService> {
    return Layer.succeed(AlertsFilesService, AlertsFilesService.of(AlertsFilesService.make(files)));
  }
}
