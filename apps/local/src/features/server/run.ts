// The instance itself (`--foreground`, which the background service runs): the server and the tunnel in this one
// process, the address checked end to end, then checked again now and then, and what it finds in running.json and
// the log. A tunnel that drops is opened again. SIGTERM or SIGINT closes both and leaves nothing behind.
import { Duration, Effect, Option, Schedule } from 'effect';
import { EvlogLogger, withLogger } from 'evlog/effect';
import type { Config } from '../../utils/config.ts';
import { clearRunning, current, log, writeRunning, type Running } from '../../utils/running.ts';
import { listenHost, Tunnel, type Checked, type Opened } from '../tunnel/index.ts';
import { Server, serverCommand, telemetryOff } from './index.ts';

const RECHECK_MS = 10 * 60_000; // a working address, checked again
const RETRY = Duration.minutes(1); // a failed check, tried again
const REOPEN = Duration.seconds(15);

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
      error: '',
      check: null,
    };
    const save = (next: Partial<Running>) => {
      state = { ...state, ...next };
      writeRunning(state);
    };
    save({});
    if (c.level === 'terminal') said(`Desktop Commander's usage stats are off in ${telemetryOff()}`);

    const server = yield* Server;
    const tunnel = yield* Tunnel;
    const bridge = yield* server
      .start({ host: listenHost(c), port: c.port, token: c.token, server: serverCommand(c.level, c.folders), said })
      .pipe(
        Effect.tapError((e) =>
          Effect.sync(() => {
            save({ phase: 'failed', error: e.message });
          }),
        ),
      );
    said(`listening on ${listenHost(c)}:${bridge.port} (${c.level})`);
    let opened: Opened | undefined;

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

    const check = (address: string) =>
      Effect.gen(function* checkOnce() {
        const checked: Checked = yield* tunnel.check(address, c.token);
        yield* note({ address, ok: checked.ok, why: checked.why });
        said(checked.ok ? `checked ${address}: the token is required and works` : `check failed: ${checked.why}`);
        save({ check: checked, phase: checked.ok ? 'up' : 'failed', error: checked.ok ? '' : checked.why });
        return checked;
      }).pipe(withLogger('local.check', { fields: { local: { way: c.way } } }));

    // open the way, check it, and open it again whenever it drops
    const keepOpen = Effect.gen(function* openWay() {
      const way = yield* tunnel.open(c, said);
      opened = way;
      said(`reachable at ${way.address}`);
      save({ address: way.address });
      yield* check(way.address);
      yield* Effect.promise(() => way.exited);
      opened = undefined;
      said('the tunnel went away; opening it again');
    }).pipe(
      Effect.tapError((e) =>
        Effect.sync(() => {
          said(`could not open ${c.way}: ${e.message}`);
          save({ phase: 'failed', error: e.message });
        }),
      ),
      Effect.ignore,
      Effect.repeat(Schedule.spaced(REOPEN)),
    );

    // a failed check is tried again each minute, a working one every ten
    const recheck = Effect.gen(function* recheckOnce() {
      const due = state.phase === 'failed' || Date.now() - (state.check?.at ?? 0) >= RECHECK_MS;
      if (opened && state.check && due) yield* check(opened.address);
    }).pipe(Effect.repeat(Schedule.spaced(RETRY)), Effect.delay(RETRY));

    yield* Effect.all([keepOpen, recheck], { concurrency: 'unbounded', discard: true });
  });
}
