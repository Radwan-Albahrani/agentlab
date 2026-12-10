// The instance itself (`--foreground`, which the background service runs): the server and a quick tunnel in this one
// process. Each time the tunnel opens, its address is reported to the hub's relay and the connector address (the
// relay's) is checked end to end; the report repeats every minute, so the hub knows the computer is there, and the
// check every ten. A tunnel that drops is opened again and its new address reported, so the agent's connector keeps
// working with nothing to do. SIGTERM or SIGINT closes both and leaves nothing behind.
import { Duration, Effect, Option, Schedule } from 'effect';
import { EvlogLogger, withLogger } from 'evlog/effect';
import { REPORT_EVERY_S } from '@agentlab/core/local-rules';
import { paired, type Config } from '@/utils/config.ts';
import { clearRunning, current, log, writeRunning, type Running } from '@/utils/running.ts';
import { connectorAddress, HubRefused, report } from '@/features/hub/index.ts';
import { Tunnel, type Checked, type Opened } from '@/features/tunnel/index.ts';
import { Server, serverCommand, telemetryOff } from '@/features/server/index.ts';
import { errorText } from '@agentlab/platform/utils/text';

const RECHECK_MS = 10 * 60_000; // a working address, checked again
const RETRY = Duration.minutes(1); // a failed check, tried again
const REOPEN = Duration.seconds(15);
const HEARTBEAT = Duration.seconds(REPORT_EVERY_S);

const note = (fields: Record<string, unknown>) =>
  Effect.flatMap(Effect.serviceOption(EvlogLogger), (l) =>
    Effect.sync(() => {
      if (Option.isSome(l)) l.value.set({ local: fields });
    }),
  );

export function runInstance(
  c: Config,
  said: (line: string) => void = (l) => {
    log(l);
  },
) {
  return Effect.gen(function* instance() {
    const other = current();
    if (other && other.pid !== process.pid) {
      return yield* Effect.fail(new Error(`it is already running (process ${other.pid}); agentlab-local stop ends it`));
    }
    let state: Running = {
      pid: process.pid,
      startedAt: Date.now(),
      phase: 'starting',
      address: '',
      tunnel: '',
      error: '',
      check: null,
    };
    const save = (next: Partial<Running>) => {
      state = { ...state, ...next };
      writeRunning(state);
    };
    save({});
    if (!paired(c)) {
      // nothing to report to: the hub's command pairs it. It ends here, so the service does not start it over and over.
      said('not paired with a hub: run the command from the hub’s “Connect your computer” sheet');
      save({ phase: 'failed', error: 'not paired with a hub yet: run the command from the hub’s sheet' });
      return;
    }
    if (c.level === 'terminal') said(`Desktop Commander's usage stats are off in ${telemetryOff()}`);

    const server = yield* Server;
    const tunnel = yield* Tunnel;
    const bridge = yield* server
      .start({ host: '127.0.0.1', port: c.port, token: c.token, server: serverCommand(c.level, c.folders), said })
      .pipe(
        Effect.tapError((e) =>
          Effect.sync(() => {
            save({ phase: 'failed', error: e.message });
          }),
        ),
      );
    said(`listening on 127.0.0.1:${bridge.port} (${c.level})`);
    let opened: Opened | undefined;
    const connector = connectorAddress(c);

    const stopAll = async (why: string) => {
      said(`stopping: ${why}`);
      await opened?.stop();
      await bridge.stop();
      clearRunning();
    };
    for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
      process.once(signal, () => {
        void stopAll(signal).finally(() => process.exit(0));
      });
    }

    // tells the hub where the tunnel is now (and what the last check found); false when the hub did not take it
    const tell = (why: string) =>
      Effect.promise(async () => {
        if (!opened) return false;
        try {
          await report(c, { url: opened.address, why });
          return true;
        } catch (e) {
          const text = errorText(e);
          said(`could not tell the hub: ${text}`);
          // a hub that no longer knows this computer will not take it until the command is run again
          if (e instanceof HubRefused && (e.status === 401 || e.status === 404)) {
            save({ phase: 'failed', error: `${text} (run the command from the hub’s sheet again)` });
          }
          return false;
        }
      });

    const check = Effect.gen(function* checkOnce() {
      const checked: Checked = yield* tunnel.check(connector, c.token);
      yield* note({ address: connector, ok: checked.ok, why: checked.why });
      said(checked.ok ? `checked ${connector}: the token is required and works` : `check failed: ${checked.why}`);
      save({ check: checked, phase: checked.ok ? 'up' : 'failed', error: checked.ok ? '' : checked.why });
      return checked;
    }).pipe(withLogger('local.check', { fields: { local: { relay: c.hub } } }));

    // tell the hub, check through it, and tell it what the check found when that is not good
    const announce = Effect.gen(function* announceOnce() {
      if (!(yield* tell(''))) return;
      const checked = yield* check;
      if (!checked.ok) yield* tell(checked.why);
    });

    // open the tunnel, announce it, and open it again whenever it drops
    const keepOpen = Effect.gen(function* openTunnel() {
      const way = yield* tunnel.open(c, said);
      opened = way;
      said(`tunnel at ${way.address}`);
      save({ tunnel: way.address, address: connector });
      yield* announce;
      yield* Effect.promise(() => way.exited);
      opened = undefined;
      save({ tunnel: '' });
      said('the tunnel went away; opening it again');
    }).pipe(
      Effect.tapError((e) =>
        Effect.sync(() => {
          said(`could not open the tunnel: ${e.message}`);
          save({ phase: 'failed', error: e.message });
        }),
      ),
      Effect.ignore,
      Effect.repeat(Schedule.spaced(REOPEN)),
    );

    // every minute: the hub is told it is still here; a failed check is tried again, a working one every ten
    const heartbeat = Effect.gen(function* beat() {
      if (!opened) return;
      if (!state.check) return yield* announce; // the hub did not take the first report
      const due = state.phase === 'failed' || Date.now() - state.check.at >= RECHECK_MS;
      if (due) yield* check;
      yield* tell(state.check.ok ? '' : state.check.why);
    }).pipe(Effect.repeat(Schedule.spaced(HEARTBEAT)), Effect.delay(RETRY));

    yield* Effect.all([keepOpen, heartbeat], { concurrency: 'unbounded', discard: true });
  });
}
