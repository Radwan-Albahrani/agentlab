// The tools that take a whole list in one call: a plan's issues made at once, and changes to many issues. Each entry is
// done on its own, in order; one that can't be done is told with why, and the others still are.
import { Cause, Context, Effect, Layer } from 'effect';
import { z } from 'zod';
import { DocketBase } from '@/core/docket-base.ts';
import { BoardsService } from '@/features/boards/index.ts';
import { identifier } from '@/features/issues/index.ts';
import { McpRefused } from './errors.ts';
import { DocketMcpFieldsService } from './fields.service.ts';
import { DocketMcpScopeService } from './scope.service.ts';
import { DocketMcpUpdateService } from './update.service.ts';
import { CHANGES, FIELDS, ISSUE, str, type Args } from './utils/args.ts';
import { refusalOf } from './utils/refusal.ts';
import type { Def } from './utils/tool.ts';

const MAX = 50; // a call answers within a minute, on a busy machine too

export class DocketMcpBatchMcp extends Context.Service<DocketMcpBatchMcp, { readonly tools: Record<string, Def> }>()(
  'agentlab/docket-mcp/DocketMcpBatchMcp',
  {
    make: Effect.gen(function* make() {
      const { log } = yield* DocketBase;
      const boards = yield* BoardsService;
      const fields = yield* DocketMcpFieldsService;
      const scope = yield* DocketMcpScopeService;
      const updates = yield* DocketMcpUpdateService;

      // one entry's answer, or why it could not be done: the list goes on either way
      const tried = <A, E>(entry: Effect.Effect<A, E>) =>
        entry.pipe(
          Effect.map((done) => ({ done })),
          Effect.catchCause((cause) => {
            const error = Cause.squash(cause);
            const why = refusalOf(error);
            if (why === undefined) log.error('docket batch entry failed:', error);
            return Effect.succeed({ why: why ?? 'That did not work.' });
          }),
        );

      const tools: Record<string, Def> = {
        create_issues: {
          title: 'Create many issues',
          description:
            'A whole plan in one call: issues and their sub-issues, made in order. parent is an existing issue, or #1 for the first issue of this list (#2 the second, and so on). Otherwise each works as in create_issue. Use it for two or more.',
          needs: ['create_issue'],
          input: z.object({
            board: z.string().optional().describe('A board key; needed when you work on more than one'),
            issues: z
              .array(
                z.object({
                  ...FIELDS,
                  title: z.string(),
                  status: z.string().optional(),
                  parent: z.string().optional().describe('ENG-12, or #1 for the first issue of this list'),
                }),
              )
              .min(1)
              .max(MAX),
          }),
          run: (who, args) =>
            Effect.gen(function* createIssues() {
              const keys: string[] = []; // by place in the list; '' when it was not made
              const created: { issue: string; title: string }[] = [];
              const failed: { title: string; why: string }[] = [];
              for (const entry of args['issues'] as Args[]) {
                const title = str(entry, 'title');
                const ref = str(entry, 'parent');
                const place = /^#(\d+)$/.exec(ref)?.[1];
                const parentKey = place ? (keys[Number(place) - 1] ?? '') : ref;
                if (ref && !parentKey) {
                  keys.push('');
                  failed.push({ title, why: `Its parent ${ref} was not made before it.` });
                  continue;
                }
                const out = yield* tried(
                  Effect.gen(function* make() {
                    const parent = parentKey
                      ? (yield* scope.issueOf(who, { parent: parentKey }, 'parent', 'work')).issue
                      : null;
                    return yield* fields.newIssue(who, { ...entry, board: args['board'] }, parent);
                  }),
                );
                const key = 'done' in out ? String(out.done['identifier']) : '';
                keys.push(key);
                if ('done' in out) created.push({ issue: key, title });
                else failed.push({ title, why: out.why });
              }
              return failed.length ? { created, failed } : { created };
            }),
        },
        update_issues: {
          title: 'Update many issues',
          description:
            'Changes to many issues in one call. Each change names its issues and what to set on all of them, as in update_issue: [{issues: ["ENG-1", "ENG-2"], status: "Done"}, {issues: ["ENG-3"], comment: "…", links: ["…"]}]. Use it for two or more.',
          needs: ['update_issue', 'move_issue'],
          input: z.object({
            changes: z
              .array(z.object({ issues: z.array(ISSUE).min(1).max(MAX), ...CHANGES }))
              .min(1)
              .max(MAX),
          }),
          run: (who, args, grants) =>
            Effect.gen(function* updateIssues() {
              const changes = args['changes'] as (Args & { issues: string[] })[];
              if (changes.reduce((n, c) => n + c.issues.length, 0) > MAX) {
                return yield* new McpRefused({
                  message: `At most ${MAX} issues in one call: send the rest in another.`,
                });
              }
              const updated: { issue: string; status: string }[] = [];
              const failed: { issue: string; why: string }[] = [];
              for (const { issues, ...change } of changes) {
                for (const ref of issues) {
                  const out = yield* tried(
                    Effect.gen(function* one() {
                      const { issue, board } = yield* updates.update(who, { ...change, issue: ref }, grants);
                      const status = yield* boards.status(board.id, issue.status);
                      return { issue: identifier(board, issue), status: status?.name ?? '' };
                    }),
                  );
                  if ('done' in out) updated.push(out.done);
                  else failed.push({ issue: ref, why: out.why });
                }
              }
              return failed.length ? { updated, failed } : { updated };
            }),
        },
      };
      return { tools };
    }),
  },
) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(
      Layer.mergeAll(DocketMcpFieldsService.layer, DocketMcpScopeService.layer, DocketMcpUpdateService.layer),
    ),
  );
}
