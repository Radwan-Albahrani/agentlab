// Running git and gh for a stack: the exit code and both outputs; an interrupted run kills the program.
import { Context, Effect, Layer } from 'effect';
import { PrStackFailed } from './errors.ts';

export interface Ran {
  code: number;
  stdout: string;
  stderr: string;
}

export class PrStacksRunClient extends Context.Service<
  PrStacksRunClient,
  { readonly run: (cmd: readonly string[], stdin?: string) => Effect.Effect<Ran, PrStackFailed> }
>()('agentlab/pr-stacks/PrStacksRunClient', {
  make: Effect.sync(() => ({
    run: (cmd: readonly string[], stdin?: string) =>
      Effect.tryPromise({
        try: async (signal) => {
          const proc = Bun.spawn([...cmd], {
            stdin: stdin === undefined ? 'ignore' : Buffer.from(stdin),
            stdout: 'pipe',
            stderr: 'pipe',
            env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1' },
            signal,
          });
          const [stdout, stderr] = await Promise.all([
            new Response(proc.stdout).text(),
            new Response(proc.stderr).text(),
          ]);
          return { code: await proc.exited, stdout, stderr };
        },
        catch: (error) => new PrStackFailed({ why: String(error) }),
      }),
  })),
}) {
  static readonly layer: Layer.Layer<PrStacksRunClient> = Layer.effect(this, this.make);
}
