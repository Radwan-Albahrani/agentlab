import { Effect } from 'effect';
import { BuildsCli } from '@/features/builds/index.ts';

const cli = Effect.flatMap(Effect.service(BuildsCli), (c) =>
  c.run(process.argv.slice(2), {
    cwd: process.cwd(),
    thread: process.env['T3CODE_THREAD_ID'] ?? '',
    out: (t) => process.stdout.write(t),
    err: (t) => process.stderr.write(t),
  }),
).pipe(Effect.provide(BuildsCli.layer));

process.exit(await Effect.runPromise(cli));
