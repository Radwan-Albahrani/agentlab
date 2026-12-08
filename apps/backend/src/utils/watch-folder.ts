// The watcher's folder (<data>/hub/watch): JSON snapshots the host API serves to the hub. Times in these files are
// seconds since the epoch, as they always were. The activity log in it belongs to the events feature.
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileAtomic } from '@agentlab/platform/files';

export const now = (): number => Date.now() / 1000;

export class WatchFolder {
  readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  path(...parts: string[]): string {
    return join(this.dir, ...parts);
  }

  // A file's JSON, or undefined when it is missing or unreadable (callers check its shape).
  load(name: string): unknown {
    try {
      return JSON.parse(readFileSync(this.path(name), 'utf8')) as unknown;
    } catch {
      return undefined;
    }
  }

  dump(name: string, data: unknown): void {
    mkdirSync(this.dir, { recursive: true });
    writeFileAtomic(this.path(name), JSON.stringify(data));
  }
}
