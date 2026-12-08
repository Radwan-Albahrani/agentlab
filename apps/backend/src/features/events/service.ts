// The activity log's rules: a line per thing the host did or saw, newest first when read, kept to the last
// EVENTS_KEPT lines. Everything that writes one (the host's checks, its API for agentctl) goes through record.
import type { Event } from '@agentlab/core/host';
import { wide } from '@agentlab/platform/log/wide';
import { Context, Effect, Layer } from 'effect';
import { EventsRepository } from './repository.ts';

export class EventsService extends Context.Service<
  EventsService,
  {
    readonly record: (kind: string, title: string, detail?: string, ok?: boolean) => Effect.Effect<void>;
    readonly list: (kinds?: readonly string[], limit?: number) => Effect.Effect<Event[]>;
    readonly trim: Effect.Effect<void>;
  }
>()('agentlab/host/events/EventsService') {
  static readonly layer: Layer.Layer<EventsService, never, EventsRepository> = Layer.effect(
    EventsService,
    Effect.gen(function* make() {
      const repo = yield* EventsRepository;
      return EventsService.of({
        record: (kind, title, detail = '', ok = true) =>
          repo.append({ kind, title, detail, ok }).pipe(wide('host.events.record', { event: { kind, ok } })),
        list: (kinds, limit = 200) => repo.recent(kinds, limit),
        trim: repo.trim,
      });
    }),
  );
}
