// The Linear sync's operations as the rest of the service and its jobs call them: a board's connection, its pull and
// re-sync, a push of one issue, the import of a team. Each runs with this service's database and Linear's access.
import type { JobView } from '@agentlab/core/jobs';
import { Context, Effect, Layer } from 'effect';
import { DocketCtx, DocketError } from '@/entry/docket/ctx.ts';
import { boardFor, type BoardRow, type PersonWho } from '@/features/boards/index.ts';
import type { LinearTeam } from './linear.client.ts';
import { LinearRepository } from './repository.ts';
import { LinearAccess, keyOf, type LinearEnv } from './utils/deps.ts';
import { pull, repair } from './utils/pull.ts';
import { push } from './utils/push.ts';
import { importBoard, importStates, runImport, setKey, setSettings, teamsFor } from './utils/settings.ts';

type Progress = (done: number, total: number) => Promise<void>;

export interface LinearOps {
  hasKey(board: string): boolean;
  // the boards whose sync is on, and those whose issues this version's sync never all re-read
  syncedBoards(): string[];
  unrepairedBoards(): string[];
  // the owner's key: checked against Linear, then kept ('' removes it and turns the sync off)
  setKey(who: PersonWho, ref: string, key: string): Promise<string>;
  setSettings(
    who: PersonWho,
    ref: string,
    v: { on: boolean; team: string; label: string; comments: boolean },
  ): Promise<string>;
  // the board's statuses follow the team's workflow, and every issue is read again so each is in its state
  followWorkflow(who: PersonWho, ref: string): Promise<string>;
  resync(who: PersonWho, ref: string): Promise<void>;
  // the import's job as it goes, for the person who started it
  importJob(who: PersonWho, id: string): Promise<JobView>;
  teamsFor(key: string): Promise<LinearTeam[]>;
  importBoard(
    who: PersonWho,
    v: { key: string; team: string; kind: 'private' | 'team'; name: string },
  ): Promise<{ board: BoardRow; job: string }>;
  runImport(board: string, last: boolean, progress: Progress): Promise<void>;
  pull(board: string): Promise<void>;
  push(board: string, issue: string): Promise<void>;
  repair(board: string, progress: Progress): Promise<void>;
}

export class LinearService extends Context.Service<LinearService, LinearOps>()('docket/LinearService') {
  static readonly layer = Layer.effect(
    LinearService,
    Effect.gen(function* linearService() {
      const ctx = yield* DocketCtx;
      const access = yield* LinearAccess;
      const store = yield* LinearRepository;
      const env: LinearEnv = { ...access, store };
      return {
        hasKey: (board) => keyOf(env, board) !== '',
        syncedBoards: () => store.syncedBoards(),
        unrepairedBoards: () => store.unrepairedBoards(),
        setKey: (who, ref, key) => setKey(ctx, env, who, ref, key),
        setSettings: (who, ref, v) => setSettings(ctx, env, who, ref, v),
        followWorkflow: async (who, ref) => {
          const message = await importStates(ctx, env, who, ref);
          await ctx.jobs.linearRepair(boardFor(ctx, who, ref, 'owner').id);
          return message;
        },
        resync: async (who, ref) => {
          const board = boardFor(ctx, who, ref, 'owner');
          if (!board.linear.on) throw new DocketError('Turn the Linear sync on first.');
          await ctx.jobs.linearRepair(board.id);
        },
        importJob: async (who, id) => {
          const job = await ctx.jobs.find(id);
          if (job?.view.name !== 'linear-import' || job.person !== who.email)
            throw new DocketError('No such import.', 404);
          return job.view;
        },
        teamsFor: (key) => teamsFor(env, key),
        importBoard: (who, v) => importBoard(ctx, env, who, v),
        runImport: async (board, last, progress) => {
          await runImport(ctx, env, board, last, progress);
        },
        pull: async (board) => {
          await pull(ctx, env, board);
        },
        push: (board, issue) => push(ctx, env, board, issue),
        repair: async (board, progress) => {
          await repair(ctx, env, board, progress);
        },
      };
    }),
  ).pipe(Layer.provide(LinearRepository.layer));
}
