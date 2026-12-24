import { Effect } from 'effect';
import { NotifyCli } from '@/features/notify/index.ts';

const argv = process.argv.slice(2);
const cli = Effect.flatMap(Effect.service(NotifyCli), (c) =>
  c.run(
    argv,
    process.env['T3CODE_THREAD_ID'] ?? '',
    (t) => process.stdout.write(t),
    (t) => process.stderr.write(t),
  ),
).pipe(Effect.provide(NotifyCli.layer));

process.exit(await Effect.runPromise(cli));
