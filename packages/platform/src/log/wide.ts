// One evlog wide event per operation for effects run synchronously (evlog/effect's withLogger awaits its drain, so
// runSync cannot run it): `set` adds to the event, which is emitted when the effect ends, with its error.
import { Cause, Effect, Exit } from 'effect';
import { createLogger } from 'evlog';
import { EvlogLogger } from 'evlog/effect';

// `tells`: whether what it came to is worth an event (a look every few seconds that found nothing is not); a failure is.
export function wide<T = unknown>(action: string, fields: Record<string, unknown> = {}, tells?: (value: T) => boolean) {
  return <A extends T, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, Exclude<R, EvlogLogger>> =>
    Effect.suspend(() => {
      const logger = createLogger({ ...fields, action });
      const start = Date.now();
      return self.pipe(
        Effect.provideService(EvlogLogger, logger),
        Effect.onExit((exit) =>
          Effect.sync(() => {
            if (Exit.isSuccess(exit) && tells && !tells(exit.value)) return;
            // a loop that is stopped by interruption ends normally
            if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause))
              logger.error(Cause.squash(exit.cause) as Error);
            logger.emit({ _durationMs: Date.now() - start });
          }),
        ),
      );
    });
}
