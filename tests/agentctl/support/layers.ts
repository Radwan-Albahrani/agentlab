// What a test hands a service in place of the real commands and files: the real Util with some methods replaced.
import { Effect } from 'effect';
import { Failed, Util, type RunOptions, type UtilApi } from '#agentctl/src/core/util.ts';

export const utilWith = (overrides: Partial<UtilApi> = {}): UtilApi => ({ ...Util.make(), ...overrides });

export type Answer = [number, string] | undefined;

// A `run` that answers each command line by `answer` (undefined: exit 0, no output) and keeps what it was asked in
// `calls`; with `check` set a non-zero answer fails as the real one does.
export function fakeRun(answer: (cmd: string[], opts: RunOptions) => Answer, calls: string[][] = []): UtilApi['run'] {
  // each run answers when the Effect runs, as the real one does: an Effect run twice asks twice
  return (cmd, opts = {}) =>
    Effect.suspend(() => {
      calls.push(cmd);
      const got = answer(cmd, opts) ?? [0, ''];
      if ((opts.check ?? true) && got[0])
        return Effect.fail(new Failed(`${cmd.join(' ')} failed (${got[0]}): ${got[1]}`));
      return Effect.succeed(got);
    });
}
