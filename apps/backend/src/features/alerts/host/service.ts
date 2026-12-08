// Alerts to the admins' phones before things die: one check every few seconds reads memory, autoheal, services, the
// watchdog and storage, moves each incident's machine, and writes the notices the hub pushes.
import type { AlertNotice } from '@agentlab/core/host';
import { wide } from '@agentlab/platform/log/wide';
import { Context, Effect, Layer } from 'effect';
import { HostContext } from '../../../host/utils/context.ts';
import { failing, type CheckFailed } from '../../../host/utils/errors.ts';
import { check, notices } from './utils/alerts.ts';

export class AlertsService extends Context.Service<
  AlertsService,
  {
    readonly check: Effect.Effect<void, CheckFailed>;
    readonly notices: Effect.Effect<AlertNotice[]>; // the recent ones, newest first
  }
>()('agentlab/host/alerts/AlertsService') {
  static readonly layer: Layer.Layer<AlertsService, never, HostContext> = Layer.effect(
    AlertsService,
    Effect.gen(function* make() {
      const host = yield* HostContext;
      return AlertsService.of({
        check: Effect.tryPromise({ try: () => check(host), catch: failing('alerts') }).pipe(
          Effect.asVoid,
          wide('host.alerts.check'),
        ),
        notices: Effect.sync(() => notices(host)),
      });
    }),
  );
}
