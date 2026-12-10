// The host's side: one check every few seconds reads memory, autoheal, services, the watchdog and storage, moves each
// incident's machine, and writes the notices the hub pushes (alerts.json).
import type { AlertNotice } from '@agentlab/core/host';
import { wide } from '@agentlab/platform/log/wide';
import { Context, Effect, Layer } from 'effect';
import { HostContext } from '@/entry/host/context.ts';
import { failing, type CheckFailed } from '@/utils/errors.ts';
import { check, notices } from './utils/alerts.ts';

export class AlertsApplier extends Context.Service<
  AlertsApplier,
  {
    readonly check: Effect.Effect<void, CheckFailed>;
    readonly notices: Effect.Effect<AlertNotice[]>; // the recent ones, newest first
  }
>()('agentlab/alerts/AlertsApplier') {
  static readonly layer: Layer.Layer<AlertsApplier, never, HostContext> = Layer.effect(
    AlertsApplier,
    Effect.gen(function* make() {
      const host = yield* HostContext;
      return AlertsApplier.of({
        check: Effect.tryPromise({ try: () => check(host), catch: failing('alerts') }).pipe(
          Effect.asVoid,
          wide('host.alerts.check'),
        ),
        notices: Effect.sync(() => notices(host)),
      });
    }),
  );
}
