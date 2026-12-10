// What people see of boards: their boards with counts, a board whole with its issues as cards, a page of its closed
// issues, and what each agent's tools are. Admins see the counts of boards they are not on, never what is on them.
import type { Board, Counts } from '@agentlab/core/docket';
import type { Tool } from '@agentlab/core/docket-model';
import { Context, Effect, Layer } from 'effect';
import { DocketCtx } from '@/entry/docket/ctx.ts';
import type { BoardRow, PersonWho } from '@/features/boards/index.ts';
import { boardsView, boardView, closedPage, countsOf, toolsView } from './utils/board-view.ts';

type Catalogue = { name: Tool; title: string; description: string; writes: boolean }[];

export interface BoardReadsApi {
  // a person's boards with their counts; admins also get every board they are not on, as counts only
  boards(who: PersonWho): ReturnType<typeof boardsView>;
  board(who: PersonWho, ref: string): Promise<Board>;
  // one page of the board's closed issues closed before `before` ("<closed at>:<id>"), newest first
  closed(who: PersonWho, ref: string, before: string): ReturnType<typeof closedPage>;
  counts(board: BoardRow): Counts;
  tools(who: PersonWho, catalogue: Catalogue): ReturnType<typeof toolsView>;
}

export class BoardReadService extends Context.Service<BoardReadService, BoardReadsApi>()('docket/BoardReadService') {
  static readonly layer = Layer.effect(
    BoardReadService,
    Effect.gen(function* boardReadService() {
      const ctx = yield* DocketCtx;
      return {
        boards: (who) => boardsView(ctx, who),
        board: (who, ref) => boardView(ctx, who, ref),
        closed: (who, ref, before) => closedPage(ctx, who, ref, before),
        counts: (board) => countsOf(ctx, board),
        tools: (who, catalogue) => toolsView(ctx, who, catalogue),
      };
    }),
  );
}
