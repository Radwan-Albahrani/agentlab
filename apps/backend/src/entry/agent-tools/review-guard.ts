import { refusalOf } from '@agentlab/platform/review/guard-rules';

// Exit 2 blocks the tool call and sends stderr back to the model; any other exit lets it through.
const input = await Bun.stdin.text();
const thread = process.env['T3CODE_THREAD_ID'] ?? '';
// every Bash and MCP call runs this, so the feature loads only for a call the rules would refuse
if (thread && refusalOf(input)) {
  const { Effect } = await import('effect');
  const { ReviewGuardLayer, ReviewGuardService } = await import('@/features/review-guard/index.ts');
  const why = await Effect.runPromise(
    Effect.flatMap(Effect.service(ReviewGuardService), (guard) => guard.verdict(input, thread)).pipe(
      Effect.provide(ReviewGuardLayer),
    ),
  );
  if (why) {
    process.stderr.write(`${why}\n`);
    process.exit(2);
  }
}
