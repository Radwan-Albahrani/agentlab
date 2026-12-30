import { Effect } from 'effect';
import { BuildsAskService, BuildsCli, RUNS_COMMANDS } from '@/features/builds/index.ts';

const args = process.argv.slice(2);
const out = (t: string | Uint8Array): void => {
  process.stdout.write(t);
};
const err = (t: string): void => {
  process.stderr.write(t);
};

const cli = Effect.flatMap(Effect.service(BuildsCli), (c) =>
  c.run(args, { cwd: process.cwd(), thread: process.env['T3CODE_THREAD_ID'] ?? '', out, err }),
).pipe(Effect.provide(BuildsCli.layer));

const runs = BuildsAskService.make().run(args, { cwd: process.cwd(), env: process.env, out, err });

process.exit(await Effect.runPromise(RUNS_COMMANDS.has(args[0] ?? '') ? runs : cli));
