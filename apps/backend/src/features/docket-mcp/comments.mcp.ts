// The comment tools: an issue's threads, a comment or a reply under the agent's name, resolving a thread, a reaction;
// each over the comments service's functions people's routes use.
import { REACTIONS } from '@agentlab/core/docket-model';
import { Context, Effect, Layer } from 'effect';
import { z } from 'zod';
import { comment, react, resolveThread } from '@/entry/docket/legacy/comments.ts';
import { identifier } from '@/features/issues/index.ts';
import { cursorOf, ISSUE, num, str } from './utils/args.ts';
import { issueOf } from './utils/scope.ts';
import { attempt, type Def } from './utils/tool.ts';
import { threads, tidy, when } from './utils/view.ts';

const commentTools: Record<string, Def> = {
  list_comments: {
    title: 'List comments',
    description: 'An issue’s comment threads, oldest first, each with its replies and reactions; paged back in time.',
    needs: ['get_issue'],
    input: z.object({
      issue: ISSUE,
      limit: z.number().int().min(1).max(100).optional().describe('Threads (default 30), the newest'),
      cursor: z.string().optional().describe("The last answer's next_cursor: older threads"),
    }),
    run: (ctx, who, args) => {
      const { issue, board } = issueOf(ctx, who, args);
      const from = cursorOf(args);
      const limit = num(args, 'limit', 30, 100);
      const said = threads(ctx, who, issue.id, limit, from);
      return tidy({
        issue: identifier(board, issue),
        threads: said.threads,
        next_cursor: said.older ? String(from + limit) : '',
      });
    },
  },
  create_comment: {
    title: 'Create a comment',
    description:
      'A comment on an issue under your name (Markdown; @handle mentions a person), or a reply in a thread: reply_to a comment id from get_issue.',
    needs: ['comment'],
    input: z.object({
      issue: ISSUE,
      body: z.string().describe('Markdown'),
      reply_to: z.string().optional().describe('A comment id: the reply joins its thread'),
    }),
    run: (ctx, who, args) =>
      Effect.gen(function* createComment() {
        const { issue, board } = issueOf(ctx, who, args);
        const { comment: said } = yield* attempt(() =>
          comment(ctx, who, issue.id, str(args, 'body'), str(args, 'reply_to')),
        );
        return tidy({
          comment: said.id,
          thread: said.parent || said.id,
          issue: identifier(board, issue),
          at: when(said.created),
        });
      }),
  },
  resolve_thread: {
    title: 'Resolve a thread',
    description:
      'Resolve a comment thread once its point is settled (it folds to one line for people), or open it again with resolved false; comment is any comment id in the thread, from get_issue.',
    needs: ['comment'],
    input: z.object({
      comment: z.string(),
      resolved: z.boolean().optional().describe('false opens it again (default true)'),
    }),
    run: (ctx, who, args) =>
      Effect.gen(function* resolveComment() {
        const on = args['resolved'] !== false;
        const { row } = yield* attempt(() => resolveThread(ctx, who, str(args, 'comment'), on));
        return { thread: row.id, resolved: on };
      }),
  },
  react: {
    title: 'React',
    description: 'Toggle your reaction on a comment.',
    needs: ['react'],
    input: z.object({ comment: z.string(), emoji: z.enum(REACTIONS) }),
    run: (ctx, who, args) => {
      const row = react(ctx, who, str(args, 'comment'), str(args, 'emoji'));
      return { comment: row.id, reacted: str(args, 'emoji') };
    },
  },
};

export class DocketMcpCommentsMcp extends Context.Service<
  DocketMcpCommentsMcp,
  { readonly tools: Record<string, Def> }
>()('agentlab/docket-mcp/DocketMcpCommentsMcp', { make: Effect.succeed({ tools: commentTools }) }) {
  static readonly layer = Layer.effect(this, this.make);
}
