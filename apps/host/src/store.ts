// The watcher's folder (<data>/hub/watch): JSON snapshots and the activity log, served to the hub by the host API.
// Times in these files are seconds since the epoch, as they always were.
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileAtomic } from '@agentlab/files';
import { Event } from '@agentlab/contracts/host';
import { EVENTS_KEPT } from './settings.ts';

export const now = (): number => Date.now() / 1000;

export class Store {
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

  // One line of the activity log, the host's only writer of it.
  event(kind: string, title: string, detail = '', ok = true): void {
    mkdirSync(this.dir, { recursive: true });
    appendFileSync(this.path('events.jsonl'), `${JSON.stringify({ at: now(), kind, title, detail, ok })}\n`);
  }

  // The last `limit` events that parse, newest first, of the kinds given (any when none).
  events(kinds?: readonly string[], limit = 200): Event[] {
    let lines: string[];
    try {
      lines = readFileSync(this.path('events.jsonl'), 'utf8')
        .split('\n')
        .slice(-EVENTS_KEPT - 1);
    } catch {
      return [];
    }
    const out: Event[] = [];
    for (const line of lines.toReversed()) {
      if (!line.trim()) continue;
      try {
        const parsed = Event.safeParse(JSON.parse(line));
        if (parsed.success && (!kinds?.length || kinds.includes(parsed.data.kind))) out.push(parsed.data);
      } catch {
        continue;
      }
      if (out.length >= limit) break;
    }
    return out;
  }

  trimEvents(): void {
    let lines: string[];
    try {
      lines = readFileSync(this.path('events.jsonl'), 'utf8').split('\n').filter(Boolean);
    } catch {
      return;
    }
    if (lines.length > EVENTS_KEPT * 1.2)
      writeFileSync(this.path('events.jsonl'), `${lines.slice(-EVENTS_KEPT).join('\n')}\n`);
  }
}
