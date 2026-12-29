import { Effect } from 'effect';
import { exitAs, isFullInstall, ThrottleRunService } from '@/features/throttle/index.ts';

const argv = process.argv.slice(2);
const [tool = '', , ...args] = argv;
const throttle = Effect.flatMap(Effect.service(ThrottleRunService), (t) => t.run(argv));

// a finished install is kept for the repository's later worktrees, in the background and behind everything else
const keep = Effect.sync(() => {
  const keeper = Bun.which('agent-git-worktree');
  if (!keeper || !isFullInstall(tool, args, process.env)) return;
  const idle = ['nice', '-n', '19', 'ionice', '-c', '3'];
  Bun.spawn([...idle, keeper, 'keep', process.cwd()], {
    stdio: ['ignore', 'ignore', 'ignore'],
    detached: true,
  }).unref();
});

const run = throttle.pipe(
  Effect.tap((outcome) => (outcome === 0 ? keep : Effect.void)),
  Effect.provide(ThrottleRunService.layer()),
);
exitAs(await Effect.runPromise(run));
