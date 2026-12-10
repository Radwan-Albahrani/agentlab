// What people see of an issue: its card on a board, and the issue whole with its comments, history, relations and links.
import type { Issue, IssueCard } from '@agentlab/core/docket';
import { Context, Effect, Layer } from 'effect';
import { DocketCtx } from '@/entry/docket/ctx.ts';
import type { BoardRow, PersonWho } from '@/features/boards/index.ts';
import type { IssueRow } from './types.ts';
import { card, issueView } from './utils/view.ts';

export interface IssueReadsApi {
  card(issue: IssueRow, board: BoardRow, viewer: string): IssueCard;
  issue(who: PersonWho, ref: string): Promise<Issue>;
}

export class IssueReadService extends Context.Service<IssueReadService, IssueReadsApi>()('docket/IssueReadService') {
  static readonly layer = Layer.effect(
    IssueReadService,
    Effect.gen(function* issueReadService() {
      const ctx = yield* DocketCtx;
      return {
        card: (issue, board, viewer) => card(ctx, issue, board, viewer),
        issue: (who, ref) => issueView(ctx, who, ref),
      };
    }),
  );
}
