// What the companion keeps of its tasks in companion.db: the tasks it follows with their ledger and review, their cards,
// the decisions the owner is asked for and the lines of a case's thread. What each part is, and when it is written, is
// utils/state.ts, utils/decisions.ts and utils/lines.ts; this is where it is read and stored.
import type { DecisionRow, LineRow } from '@agentlab/platform/companion';
import { Context, Effect, Layer } from 'effect';
import { serve } from '@/utils/companion-runtime.ts';
import { TasksRepository, type LinesWhole, type StoredTask, type TasksBatch } from './repository.ts';
import type { CardRow } from './schema.ts';

export class TasksService extends Context.Service<
  TasksService,
  {
    readonly followed: Effect.Effect<StoredTask[]>;
    readonly save: (batch: TasksBatch) => Effect.Effect<void>;
    readonly cards: (rows: readonly CardRow[]) => Effect.Effect<void>;
    // the decisions now: these, every other one gone
    readonly decisions: (rows: readonly DecisionRow[]) => Effect.Effect<void>;
    readonly answered: Effect.Effect<DecisionRow[]>;
    // the ids of the stored lines a `whole` conversation no longer has come back
    readonly lines: (rows: readonly LineRow[], whole?: LinesWhole) => Effect.Effect<string[]>;
  }
>()('agentlab/tasks/TasksService', {
  make: Effect.gen(function* make() {
    const repo = yield* TasksRepository;
    return { ...repo };
  }),
}) {
  static readonly layer = Layer.effect(TasksService, TasksService.make);
}

serve(() => TasksService.layer.pipe(Layer.provide(TasksRepository.layer)));
