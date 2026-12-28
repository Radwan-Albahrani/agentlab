import { Effect } from 'effect';
import { ReviewsCli } from '@/features/reviews/index.ts';

const argv = process.argv.slice(2);
const cli = Effect.flatMap(Effect.service(ReviewsCli), (c) =>
  c.run(
    argv,
    process.cwd(),
    (t) => process.stdout.write(t),
    (t) => process.stderr.write(t),
  ),
).pipe(Effect.provide(ReviewsCli.layer));

process.exit(await Effect.runPromise(cli));
