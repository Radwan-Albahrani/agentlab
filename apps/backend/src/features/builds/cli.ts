// The `shared-build` command of a chat: a finished build fetched from or handed to the agent's Accounts app, with exit
// codes a script can follow. Any failure is exit 1, so a caller builds it itself.
import { spawnSync } from 'node:child_process';
import { githubName } from '@agentlab/core/docket-repo';
import type { Looked } from '@agentlab/core/builds';
import { errorText } from '@agentlab/platform/utils/text';
import { Context, Effect, Layer } from 'effect';
import { BuildsFailed } from './errors.ts';
import { BuildsOwnerClient, type BuildsCalls } from './owner.client.ts';
import { askedOf, EXIT, listSaid, lookedSaid, POLL_MS, USAGE, type Asked } from './utils/command.ts';

export interface BuildsRun {
  cwd: string;
  thread: string; // the chat it runs in ('' none)
  out: (t: string) => void;
  err: (t: string) => void;
  calls?: BuildsCalls;
  pollMs?: number;
}

export class BuildsCli extends Context.Service<
  BuildsCli,
  { readonly run: (args: string[], run: BuildsRun) => Effect.Effect<number> }
>()('agentlab/builds/BuildsCli', {
  make: Effect.gen(function* make() {
    const owner = yield* BuildsOwnerClient;
    const asked = <A>(work: () => Promise<A>) =>
      Effect.tryPromise({ try: work, catch: (error) => new BuildsFailed({ message: errorText(error) }) });

    const remoteOf = (cwd: string) =>
      Effect.suspend(() => {
        const found = spawnSync('git', ['-C', cwd, 'remote', 'get-url', 'origin'], { encoding: 'utf8' });
        const name = githubName(found.status === 0 ? found.stdout.trim() : '').toLowerCase();
        return name
          ? Effect.succeed(name)
          : Effect.fail(new BuildsFailed({ message: 'no GitHub remote here: give --repo owner/name' }));
      });

    // the answer's exit code, printed as words or as JSON
    const said = (run: BuildsRun, json: boolean, code: number, text: string, value: object) =>
      Effect.sync(() => {
        if (json) run.out(`${JSON.stringify(value)}\n`);
        else (code === EXIT.ok ? run.out : run.err)(`${text}\n`);
        return code;
      });

    const off = 'Shared builds are turned off by the admin.';

    const perform = (run: BuildsRun, what: Exclude<Asked, { command: 'help' }>) =>
      Effect.gen(function* performing() {
        const calls = run.calls ?? (yield* owner.calls());
        if (what.command === 'list') {
          const got = yield* asked(() => calls.list({}));
          return got.state === 'off'
            ? yield* said(run, what.json, EXIT.off, off, got)
            : yield* said(run, what.json, EXIT.ok, listSaid(got.builds, Date.now()), got);
        }
        const repo = what.repo || (yield* remoteOf(run.cwd));
        const ref = { repo, key: what.key };
        if (what.command === 'put') {
          const got = yield* asked(() => calls.put({ ...ref, file: what.file, note: what.note }));
          if (got.state === 'off') return yield* said(run, what.json, EXIT.off, off, got);
          const text = got.state === 'exists' ? `Already there: nothing changed.` : `Stored ${what.file} for ${repo}.`;
          return yield* said(run, what.json, EXIT.ok, text, got);
        }
        if (what.command !== 'get') {
          const drop = what.command === 'drop';
          const got = yield* asked(() => (drop ? calls.drop(ref) : calls.release(ref)));
          if (got.state === 'off') return yield* said(run, what.json, EXIT.off, off, got);
          if (drop)
            return yield* said(
              run,
              what.json,
              got.found ? EXIT.ok : EXIT.missing,
              got.found ? 'Removed.' : 'Not there.',
              got,
            );
          return yield* said(run, what.json, EXIT.ok, got.found ? 'Claim released.' : 'You had no claim on it.', got);
        }
        const look = () => asked(() => calls.get({ ...ref, out: what.out, claim: what.claim, holder: run.thread }));
        const deadline = Date.now() + what.wait * 60_000;
        let looked: Looked = yield* look();
        while (looked.state === 'building' && Date.now() < deadline) {
          yield* Effect.sleep(Math.min(run.pollMs ?? POLL_MS, Math.max(0, deadline - Date.now())));
          looked = yield* look();
        }
        const code = {
          found: EXIT.ok,
          missing: EXIT.missing,
          building: EXIT.building,
          off: EXIT.off,
        }[looked.state];
        return yield* said(run, what.json, code, lookedSaid(looked, repo, what.out), looked);
      });

    return {
      run: (args, run) => {
        const what = askedOf(args, run.cwd);
        if ('error' in what)
          return Effect.sync(() => {
            run.err(`shared-build: ${what.error}\n`);
            return EXIT.error;
          });
        if (what.command === 'help')
          return Effect.sync(() => {
            run.out(`${USAGE}\n`);
            return EXIT.ok;
          });
        return perform(run, what).pipe(
          Effect.catchTag('BuildsFailed', (error) =>
            said(run, what.json, EXIT.error, `shared-build: ${error.message}`, {
              state: 'error',
              error: error.message,
            }),
          ),
        );
      },
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(BuildsOwnerClient.layer));
}
