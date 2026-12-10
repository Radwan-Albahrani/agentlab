// The hub's side: homelab alerts to the admins' iPhones, the host watcher's notices (memory pressure, an autoheal
// restart, a service down, the freeze watchdog having fired), each one a `bark` job for every admin who wants it. The
// rules are utils/notify.ts; the host's side is applier.service.ts.
import type { AlertNotice } from '@agentlab/core/host';
import { wide } from '@agentlab/platform/log/wide';
import { Context, Effect, Layer } from 'effect';
import type { Ping } from '@/features/push/index.ts';
import { failing, type CheckFailed } from '@/utils/errors.ts';
import { pingOf, round, type Sources } from './utils/notify.ts';

export class AlertsService extends Context.Service<
  AlertsService,
  {
    // one look at the host's notices; how many pushes went out
    readonly round: (at?: number) => Effect.Effect<number, CheckFailed>;
    readonly ping: (person: string, notice: AlertNotice) => Ping;
  }
>()('agentlab/alerts/AlertsService') {
  static layer(from: Sources): Layer.Layer<AlertsService> {
    return Layer.succeed(
      AlertsService,
      AlertsService.of({
        round: (at = Date.now() / 1000) =>
          Effect.tryPromise({ try: () => round(from, at), catch: failing('alerts') }).pipe(wide('hub.alerts.round')),
        ping: (person, notice) => pingOf(from.url ?? '', person, notice),
      }),
    );
  }
}
