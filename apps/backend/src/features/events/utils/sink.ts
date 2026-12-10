// The events service as the plain calls the host's checks make (`host.events`): it runs its effects at once.
import { Effect, Layer } from 'effect';
import type { EventSink } from '@/entry/host/context.ts';
import { EventsRepository } from '@/features/events/repository.ts';
import { EventsService } from '@/features/events/service.ts';

export function eventSink(dir: string): EventSink {
  const service = Effect.runSync(
    Effect.service(EventsService).pipe(
      Effect.provide(EventsService.layer.pipe(Layer.provide(EventsRepository.layer(dir)))),
    ),
  );
  return {
    record: (kind, title, detail, ok) => {
      Effect.runSync(service.record(kind, title, detail, ok));
    },
    list: (kinds, limit) => Effect.runSync(service.list(kinds, limit)),
    trim: () => {
      Effect.runSync(service.trim);
    },
  };
}
