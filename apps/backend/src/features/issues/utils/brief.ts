// An issue as the agent is told it (the link's IssueBrief), for a run or an @mention.
import type { toAgent } from '@agentlab/core/docket-link';
import type { z } from 'zod';
import { hubLink, type Ctx } from '@/entry/docket/ctx.ts';
import type { BoardRow } from '@/features/boards/index.ts';
import type { IssueRow } from '@/features/issues/types.ts';
import { identifier } from './identifier.ts';

type Brief = z.input<(typeof toAgent)['startRun']['input']>['issue'];

export function issueBrief(ctx: Ctx, issue: IssueRow, board: BoardRow): Brief {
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
