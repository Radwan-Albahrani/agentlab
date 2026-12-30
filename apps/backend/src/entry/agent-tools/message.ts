import { Effect } from 'effect';
import { MessagesLayer, MessagesService } from '@/features/messages/index.ts';

const cli = Effect.flatMap(Effect.service(MessagesService), (m) =>
  m.run(process.argv.slice(2), {
    root: '/workspace/.companion',
    thread: process.env['T3CODE_THREAD_ID'] ?? '',
    out: (t) => process.stdout.write(t),
    err: (t) => process.stderr.write(t),
  }),
).pipe(Effect.provide(MessagesLayer));

process.exit(await Effect.runPromise(cli));
