// A companion asked by @mention on an issue, as Docket knows it: the ask that starts it, the agent's reports of how it
// went (a failed one is told in the thread) and the runs an issue shows. The agent's side of it is service.ts.
import { Context, Effect, Layer } from 'effect';
import { newId } from '@/core/utils/ids.ts';
import { DocketBase } from '@/core/docket-base.ts';
import { Outside } from '@/entry/docket/outside.ts';
import { BoardsService, type BoardRow } from '@/features/boards/index.ts';
import { CommentsEditService, CommentsService, type CommentRow } from '@/features/comments/index.ts';
import { issueBrief } from '@/entry/docket/legacy/issues.ts';
import { IssuesService, type IssueRow } from '@/features/issues/index.ts';
import { MentionNotFound } from './errors.ts';
import type { MentionCall, MentionReport, MentionSummary, MentionViewRow } from './utils/types.ts';
import { actorOfRun, queuedRun, replyTo, summaryOf } from './utils/view.ts';
import { MentionsViewRepository } from './view.repository.ts';

export class MentionsViewService extends Context.Service<
  MentionsViewService,
  {
    // the person's @mention: a run queued, its agent dispatched
    readonly ask: (a: {
      issue: IssueRow;
      board: BoardRow;
      comment: CommentRow;
      root: string;
      agent: string;
      companion: string;
      by: string;
    }) => Effect.Effect<MentionViewRow>;
    // the agent's report of a mention run it was dispatched
    readonly report: (agent: string, input: MentionReport) => Effect.Effect<void, MentionNotFound>;
    readonly mentionsOf: (issue: string) => Effect.Effect<MentionSummary[]>;
    // a mention's call gave up: the run failed, and its asker is told in the thread
    readonly unreached: (d: MentionCall, why: string) => Effect.Effect<void, MentionNotFound>;
    // the hub tried a failed mention again: it goes back in line
    readonly retrying: (d: MentionCall) => Effect.Effect<void>;
    // the last run a person asked in a thread
    readonly lastAsked: (issue: string, root: string, by: string) => Effect.Effect<MentionViewRow | undefined>;
    // every run on the board's issues, gone with the board
    readonly dropOfBoard: (board: string) => Effect.Effect<void>;
  }
>()('agentlab/mentions/MentionsViewService') {
  static readonly make = Effect.gen(function* make() {
    const { now, jobs } = yield* DocketBase;
    const outside = yield* Outside;
    const repo = yield* MentionsViewRepository;
    const issues = yield* IssuesService;
    const boards = yield* BoardsService;
    const comments = yield* CommentsService;
    const commentsEdit = yield* CommentsEditService;
    const report = (agent: string, input: MentionReport) =>
      Effect.gen(function* report() {
        const run = yield* repo.get(input.mentionId);
        if (!run || run.agent !== agent) {
          return yield* new MentionNotFound({ message: `No mention run ${input.mentionId} of ${agent}.` });
        }
        if (run.state === 'answered' || run.state === 'failed') return; // a report sent again
        const issue = yield* issues.byId(run.issue);
        const board = issue ? yield* boards.byId(issue.board) : undefined;
        const actor = actorOfRun(agent, run.companion);
        if (input.state === 'started') {
          yield* repo.save(run.id, { state: 'started', thread: input.thread ?? '' });
          return;
        }
        const ended = now();
        if (input.state === 'answered') {
          const reply = replyTo(run, yield* comments.ofIssue(run.issue));
          yield* repo.save(run.id, {
            state: 'answered',
            ended,
            reply: reply ?? '',
            ...(input.thread ? { thread: input.thread } : {}),
          });
          if (issue && board) {
            yield* outside.promise((c) =>
              c.above.addNotice(c, { person: run.by, board, issue, kind: 'reply', by: actor, comment: reply ?? '' }),
            );
          }
          return;
        }
        const why = (input.reason ?? 'the chat ended without an answer').slice(0, 300);
        yield* repo.save(run.id, { state: 'failed', ended, reason: why });
        if (issue && board && !issue.archived) {
          // its text is never empty and it gives no id, so the comment is never refused
          const said = yield* Effect.orDie(
            commentsEdit.insertComment(issue, actor, `_I could not answer: ${why}._`, run.root),
          );
          yield* outside.promise((c) =>
            c.above.addNotice(c, { person: run.by, board, issue, kind: 'reply', by: actor, comment: said.id }),
          );
        }
      });
    return {
      ask: (a) =>
        Effect.gen(function* ask() {
          const row = queuedRun(
            {
              id: newId(),
              issue: a.issue.id,
              comment: a.comment.id,
              root: a.root,
              agent: a.agent,
              companion: a.companion,
              by: a.by,
            },
            now(),
          );
          yield* repo.insert(row);
          yield* issues.log(a.issue.id, 'asked_companion', `person:${a.by}`, '', '', a.companion || a.agent);
          const brief = yield* outside.sync((c) => issueBrief(c, a.issue, a.board));
          const byName = yield* issues.actorName({ kind: 'person', email: a.by });
          yield* Effect.promise(() =>
            jobs.dispatch({
              call: 'runMention',
              agent: a.agent,
              issue: a.issue.id,
              input: {
                mentionId: row.id,
                ...(a.companion ? { companion: a.companion } : {}),
                root: a.root,
                issue: brief,
                comment: { id: a.comment.id, body: a.comment.body, by: { kind: 'person', email: a.by }, byName },
              },
            }),
          );
          return row;
        }),
      report,
      mentionsOf: (issue) => Effect.map(repo.ofIssue(issue), (rows) => rows.map(summaryOf)),
      unreached: (d, why) => report(d.agent, { mentionId: d.input.mentionId, state: 'failed', reason: why }),
      retrying: (d) =>
        Effect.gen(function* retrying() {
          const row = yield* repo.get(d.input.mentionId);
          if (row?.state === 'failed') yield* repo.save(row.id, { state: 'queued', reason: '', ended: 0 });
        }),
      lastAsked: repo.lastAsked,
      dropOfBoard: (board) =>
        Effect.gen(function* dropOfBoard() {
          const ids = yield* issues.ofBoard(board);
          if (ids.length > 0) yield* repo.dropOfIssues(ids);
        }),
    } satisfies MentionsViewService['Service'];
  });

  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(MentionsViewRepository.layer));
}
