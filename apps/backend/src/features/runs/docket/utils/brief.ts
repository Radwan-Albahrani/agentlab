// An issue as the agent is told it (the link's IssueBrief), for a run or an @mention.
import type { toAgent } from '@agentlab/core/docket-link';
import type { z } from 'zod';
import type { BoardRow, IssueRow } from '../../../../docket/access.ts';
import { hubLink, type Ctx } from '../../../../entry/docket/ctx.ts';
import { identifier } from '../../../../docket/inbox.ts';

type Brief = z.input<(typeof toAgent)['startRun']['input']>['issue'];

export function brief(ctx: Ctx, issue: IssueRow, board: BoardRow): Brief {
  return {
    id: issue.id,
    identifier: identifier(board, issue),
    title: issue.title,
    body: issue.body,
    url: hubLink(ctx, `/docket/${identifier(board, issue)}`),
    board: { id: board.id, key: board.key, name: board.name },
    labels: issue.labels,
    priority: issue.priority,
  };
}
