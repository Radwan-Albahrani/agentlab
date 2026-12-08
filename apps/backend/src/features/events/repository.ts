// The activity log, events.jsonl in the watcher's folder, a line per event with its time in seconds. This is the one
// place that writes it: every other part of the host, and agentctl through the host API, records through the service.
// Appends and trims take the file's lock, so a line written during a trim is kept.
import { mkdirSync, readFileSync } from 'node:fs';
import { appendLine, trimLines } from '@agentlab/platform/files';
import { Event } from '@agentlab/core/host';
import { Context, Effect, Layer } from 'effect';
import { join } from 'node:path';
import { EVENTS_KEPT } from '../../host/utils/settings.ts';
import { now } from '../../host/utils/watch-folder.ts';

export interface NewEvent {
  kind: string;
  title: string;
  detail: string;
  ok: boolean;
}

export class EventsRepository extends Context.Service<
  EventsRepository,
  {
    readonly append: (event: NewEvent) => Effect.Effect<void>;
    // the last `limit` events that parse, newest first, of the kinds given (any when none)
    readonly recent: (kinds: readonly string[] | undefined, limit: number) => Effect.Effect<Event[]>;
    readonly trim: Effect.Effect<void>;
  }
>()('agentlab/host/events/EventsRepository') {
  static layer(dir: string): Layer.Layer<EventsRepository> {
    const path = join(dir, 'events.jsonl');
    return Layer.succeed(
      EventsRepository,
      EventsRepository.of({
        append: (event) =>
          Effect.sync(() => {
            mkdirSync(dir, { recursive: true });
            appendLine(path, JSON.stringify({ at: now(), ...event }));
          }),
        recent: (kinds, limit) =>
          Effect.sync(() => {
            let lines: string[];
            try {
              lines = readFileSync(path, 'utf8')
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
          }),
        trim: Effect.sync(() => {
          trimLines(path, EVENTS_KEPT, EVENTS_KEPT * 1.2);
        }),
      }),
    );
  }
}
