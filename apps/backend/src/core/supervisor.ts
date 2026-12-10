// The agent's supervisord programs the Accounts app starts and stops: the account pool, code mode.
import type { Exec } from '@/core/shell.ts';
import { Shell } from '@/core/shell.ts';
import { Context, Effect, Layer } from 'effect';

// What it asks of a shell: a program and its arguments.
interface Executing {
  exec(argv: string[]): Effect.Effect<Exec>;
}

export interface SupervisorApi {
  // starts or stops `program` so it runs exactly when `on`
  supervise(program: string, on: boolean): Effect.Effect<void>;
}

export class Supervisor extends Context.Service<Supervisor, SupervisorApi>()('agentlab/Supervisor') {
  // `conf`: the supervisord config the agent's supervisorctl reads
  static make(shell: Executing, conf: string): SupervisorApi {
    const supervisor = ['supervisorctl', '-c', conf];
    return {
      supervise: (program, on) =>
        Effect.gen(function* supervising() {
          const status = (yield* shell.exec([...supervisor, 'status', program])).stdout;
          const running = status.includes('RUNNING') || status.includes('STARTING');
          if (on !== running) yield* shell.exec([...supervisor, on ? 'start' : 'stop', program]);
        }),
    };
  }

  static layer(conf: string): Layer.Layer<Supervisor, never, Shell> {
    return Layer.effect(
      Supervisor,
      Effect.map(Effect.service(Shell), (shell) => Supervisor.make(shell, conf)),
    );
  }
}

// Starts or stops program so it runs exactly when `on`, through the shell `sh` of the Accounts app's context.
export const supervise = (
  ctx: { sh: { exec(argv: string[]): Promise<Exec> }; env: { supervisorConf: string } },
  program: string,
  on: boolean,
): Promise<void> =>
  Effect.runPromise(
    Supervisor.make({ exec: (argv) => Effect.promise(() => ctx.sh.exec(argv)) }, ctx.env.supervisorConf).supervise(
      program,
      on,
    ),
  );
