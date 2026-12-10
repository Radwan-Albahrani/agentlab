// A person's Docket inbox as it is shown: how an actor and a comment read in a notice, and a notice as the page names it.
// Mentions, replies on issues they follow, issues they follow done or canceled, issues assigned to them or their agents,
// asks from their agents' runs and invitations are the notices service's.
import type { Notice, NoticeActor } from '@agentlab/core/docket';
import type { Ctx } from '@/entry/docket/ctx.ts';
import { nameOf } from '@/entry/docket/legacy/issues.ts';
import { identifier } from '@/features/issues/index.ts';
import type { NoticeRow } from '../notices.repository.ts';

const EXCERPT = 160; // characters of a comment a notice carries

export type NoticeKind = 'mention' | 'reply' | 'assigned' | 'ask' | 'invite' | 'status';

// Who an actor key is, as a notice or an ask shows them.
export function actorOf(ctx: Ctx, key: string): NoticeActor {
  const name = nameOf(ctx, key);
  if (key.startsWith('agent:')) {
    const [agent = '', companion] = key.slice('agent:'.length).split('/');
    return { kind: 'agent', name, agent, companion: companion ? name : '' };
  }
  const person = key.startsWith('person:') || key.startsWith('linear:');
  return { kind: person ? 'person' : 'docket', name: key === 'pipeline' ? 'Docket' : name, agent: '', companion: '' };
}

// A comment's first words as plain text: Markdown marks, links and code blocks taken out, on one line.
export function excerptOf(body: string): string {
  const plain = body
    .replace(/```[\s\S]*?(```|$)/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, '')
    .replace(/[*_~`]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return plain.length > EXCERPT ? `${plain.slice(0, EXCERPT - 1).trimEnd()}…` : plain;
}

// A notice row as the page shows it, with the comment it quotes (none when it is gone).
export function noticeView(ctx: Ctx, n: NoticeRow, said: { deleted: boolean; body: string } | undefined): Notice {
  const issue = n.issue ? ctx.issues.byId(n.issue) : undefined;
  const boardId = issue?.board ?? n.board;
  const board = boardId ? ctx.boards.byId(boardId) : undefined;
  return {
    id: n.id,
    issue: board && issue ? identifier(board, issue) : '',
    board: board?.key ?? '',
    title: issue?.title ?? board?.name ?? '',
    kind: n.kind,
    by: nameOf(ctx, n.by),
    actor: actorOf(ctx, n.by),
    comment: said && !said.deleted ? n.comment : '',
    excerpt: said && !said.deleted ? excerptOf(said.body) : '',
    canceled: n.canceled,
    at: n.at,
    read: n.read,
  };
}
