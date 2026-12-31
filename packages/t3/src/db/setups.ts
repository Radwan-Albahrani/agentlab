// The chats whose worktree setup failed, read from T3's database: nothing starts in one until the setup is retried.
import { and, eq, inArray, ne, notInArray } from 'drizzle-orm';
import { Effect } from 'effect';
import { networkError } from '@agentlab/platform/io/online';
import { endedSince, epochMs, field, inProgress, parentOf, query, stamp, type T3, type T3DbError } from './index.ts';
import { Run, Thread, TurnItem } from './schema.ts';
import { closedBy, setupPending } from './stopped.ts';

// A setup that failed for what can pass by itself and that nobody stopped.
export interface StuckSetup {
  thread: string;
  title: string;
  run: string; // the run T3 retries: the same one each time
  requested: number; // epoch ms
  failed: number; // epoch ms: one per failed try
}

// A git command that ran out of time or met another's lock, or T3 restarting under it.
const PASSES =
  /timed? ?out|\.lock['"]?: File exists|unable to create [^\n]*\.lock|cannot lock ref|another git process|server restarted/i;

export const setupPasses = (error: string): boolean => PASSES.test(error) || networkError(error);

// The stuck setups that failed within `recent`, of every chat or of `threads`.
export function stuckSetups(
  db: T3,
  now: number,
  recent: number,
  threads?: readonly string[],
): Effect.Effect<StuckSetup[], T3DbError> {
  return Effect.gen(function* stuck() {
    const going = db
      .select({ thread: Run.threadId })
      .from(Run)
      .where(and(inProgress(), ne(Run.status, 'queued')));
    const rows = yield* query(() =>
      db
        .select({
          run: Run.runId,
          thread: Run.threadId,
          done: Run.completedAt,
          asked: Run.requestedAt,
          title: Thread.title,
          deleted: Thread.deletedAt,
          payload: Thread.payload,
          parent: parentOf(Thread.payload),
        })
        .from(Run)
        .innerJoin(Thread, eq(Thread.threadId, Run.threadId))
        .where(
          and(
            endedSince(stamp(now - recent)),
            inArray(Run.status, ['failed', 'interrupted']),
            setupPending(),
            notInArray(Run.threadId, going),
            ...(threads ? [inArray(Run.threadId, [...threads])] : []),
          ),
        )
        .all(),
    );
    const open = rows.filter((r) => !closedBy(r));
    if (!open.length) return [];
    const runOf = field(TurnItem.payload, 'runId');
    const items = yield* query(() =>
      db
        .select({ run: runOf, type: TurnItem.type, output: field(TurnItem.payload, 'output') })
        .from(TurnItem)
        .where(
          and(
            inArray(TurnItem.threadId, [...new Set(open.map((r) => r.thread))]),
            inArray(TurnItem.type, ['command_execution', 'run_interrupt_request']),
            inArray(
              runOf,
              open.map((r) => r.run),
            ),
          ),
        )
        .all(),
    );
    // a stop the person (or agentlab) asked for is never retried
    const stopped = new Set(items.filter((i) => i.type === 'run_interrupt_request').map((i) => i.run));
    const passing = new Set(
      items.filter((i) => i.type === 'command_execution' && setupPasses(i.output ?? '')).map((i) => i.run),
    );
    return open
      .filter((r) => passing.has(r.run) && !stopped.has(r.run))
      .map((r) => ({
        thread: r.thread,
        title: r.title ?? '',
        run: r.run,
        requested: epochMs(r.asked),
        failed: epochMs(r.done),
      }));
  });
}
