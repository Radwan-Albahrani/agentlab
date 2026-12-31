// A report from the agent that runs a run: the one writer of run_view's execution columns. The stage moves only along
// the stages, the issue follows, and what Docket asked of the run is done once the report shows it taken.
import type { IssueBrief } from '@agentlab/core/docket-link';
import { canMove, RUNNING } from '@agentlab/core/docket-model';
import { clipWords } from '@agentlab/core/text-rules';
import { Context, Effect, Layer } from 'effect';
import type { z } from 'zod';
import { DocketBase } from '@/core/docket-base.ts';
import { DocketJobs } from '@/core/docket-jobs.ts';
import { saidCommentId, watchablePr } from '@/core/utils/docket-runs.ts';
import { BoardsAccessService, BoardsService } from '@/features/boards/index.ts';
import { authorKey, CommentsRepository, linearName } from '@/features/comments/index.ts';
import { boundComments } from './utils/comments.ts';
import { IssuesCompanionsService, IssuesService, type IssueRow } from '@/features/issues/index.ts';
import { RunsCardService } from './card.service.ts';
import { RunsCurrentService } from './current.service.ts';
import { RunConflict, RunNotFound, type CardFailure } from './errors.ts';
import { RunsFollowService } from './follow.service.ts';
import { RunsNoticesService } from './notices.service.ts';
import { RunsRequestsService } from './requests.service.ts';
import { haltAfter, late, resumeToOf, type Report } from './utils/report.ts';
import type { RunRow } from './utils/rows.ts';
import { RunsViewService } from './view.service.ts';

export class RunsReportService extends Context.Service<
  RunsReportService,
  {
    readonly report: (agent: string, input: Report) => Effect.Effect<void, RunNotFound | RunConflict | CardFailure>;
    // an issue as it is now, for an agent that has a run of it (null: no such issue, or none of the agent's runs is for it)
    readonly issueFor: (agent: string, id: string) => Effect.Effect<z.input<typeof IssueBrief> | null>;
  }
>()('agentlab/runs/RunsReportService') {
  static readonly make = Effect.gen(function* make() {
    const { now } = yield* DocketBase;
    const views = yield* RunsViewService;
    const boards = yield* BoardsService;
    const access = yield* BoardsAccessService;
    const issues = yield* IssuesService;
    const current = yield* RunsCurrentService;
    const following = yield* RunsFollowService;
    const requests = yield* RunsRequestsService;
    const card = yield* RunsCardService;
    const notices = yield* RunsNoticesService;
    const jobs = yield* DocketJobs;
    const companions = yield* IssuesCompanionsService;
    const comments = yield* CommentsRepository;
    // the board's "Watch merged work": only what the board's own agent did
    const watchMerged = (boardAgent: string, run: RunRow, issue: IssueRow) =>
      Effect.gen(function* watchMerged() {
        const followed = views.filedBy(run.id) !== undefined;
        const pr = watchablePr(run, followed, companions.reposOf([run.agent]));
        if (!pr || run.agent !== boardAgent) return;
        const input = { runId: run.id, pr: pr.url };
        yield* Effect.orDie(jobs.dispatch({ call: 'watchMerged', agent: run.agent, issue: issue.id, input }));
      });
    return {
      issueFor: (agent, id) =>
        Effect.gen(function* issueFor() {
          if (!views.ofIssues([id]).some((r) => r.agent === agent)) return null;
          const issue = yield* issues.byId(id);
          const board = issue && (yield* boards.byId(issue.board));
          if (!issue || !board) return null;
          const owner = yield* access.ownerOf(agent);
          const said = [];
          for (const c of yield* comments.ofIssue(issue.id)) {
            if (c.deleted) continue;
            said.push({
              id: c.id,
              by: linearName(c.author) ?? (yield* issues.nameOf(authorKey(c.author))),
              at: c.created,
              body: c.body,
              owner: c.author.kind === 'person' && c.author.email === owner,
            });
          }
          return { ...(yield* issues.brief(issue, board)), ...boundComments(said) };
        }),
      report: (agent, input) =>
        Effect.gen(function* report() {
          const run = views.reported(input.runId);
          if (!run || run.agent !== agent) {
            return yield* new RunNotFound({ message: `No run ${input.runId} of ${agent}.` });
          }
          // the agent's outbox numbers its reports: one it sent again, or one a newer report overtook, changes nothing
          if (input.seq !== undefined && input.seq <= run.seq) return;
          const seq = input.seq ?? run.seq;
          if (late(run, input.stage, views.pending(run.id))) {
            views.save(run.id, { seq });
            return;
          }
          const caughtUp = input.caughtUp && run.seq === 0;
          if (input.stage !== run.stage && !caughtUp && !canMove(run.stage, input.stage)) {
            return yield* new RunConflict({ message: `A run can’t go from ${run.stage} to ${input.stage}.` });
          }
          const issue = yield* issues.get(run.issue);
          const board = yield* boards.get(issue.board);
          const over = !RUNNING.includes(input.stage);
          const ask = over ? null : input.ask ? { kind: input.ask.kind, text: input.ask.text, at: now() } : null;
          const kept = haltAfter(run, input);
          if ('conflict' in kept) return yield* new RunConflict({ message: kept.conflict });
          const { halt } = kept;
          // queued before the run is saved: a report sent again after a crash asks again, under the same job id
          if (input.stage === 'merged' && run.stage !== 'merged' && board.pipeline.watch) {
            yield* watchMerged(
              board.pipeline.agent ?? '',
              { ...run, stage: input.stage, pr: input.pr ?? run.pr },
              issue,
            );
          }
          // on a running stage, a report that only sets or clears the wait leaves the rest (its detail, its ask) as it is
          const waitOnly = input.wait !== undefined && input.stage === run.stage && input.stage !== 'queued' && !over;
          // a running stage keeps the wait its chat's usage limit set until it is cleared or the stage moves on
          const keeps = input.stage !== 'queued' && input.stage === run.stage && !over;
          const wait = keeps && input.wait === undefined ? run.wait : (input.wait ?? null);
          // a run that reached its chat again is no longer something to resume; one that failed on the way keeps where it was
          const reached = RUNNING.includes(input.stage) && input.stage !== 'queued';
          views.save(run.id, {
            stage: input.stage,
            detail: waitOnly ? run.detail : input.detail,
            ...(input.pr ? { pr: input.pr } : {}),
            ...(input.noPr !== undefined ? { noPr: input.noPr } : {}),
            ...(input.result !== undefined ? { result: input.result } : {}),
            ...(input.doneWhen !== undefined ? { doneWhen: input.doneWhen } : {}),
            ...(input.picked !== undefined ? { picked: input.picked } : {}),
            ask: waitOnly ? run.ask : ask,
            halt: waitOnly ? run.halt : halt,
            wait,
            ...(reached ? { resumeTo: '', stopCause: '', stopBy: '' } : {}),
            ...resumeToOf(input),
            ...(input.stopCause !== undefined ? { stopCause: input.stopCause, stopBy: input.stopBy ?? '' } : {}),
            ...(RUNNING.includes(input.stage) ? { dismissed: false } : {}),
            ...(input.stage === 'merge_ok' ? {} : { mergeAt: 0 }),
            seq,
            updated: now(),
          });
          yield* requests.settle(run, views.reported(run.id) ?? run);
          const by = `agent:${agent}`;
          if (input.stage !== run.stage) yield* issues.log(issue.id, 'stage', by, run.stage, input.stage, input.detail);
          if (input.climbed) yield* issues.log(issue.id, 'climbed', by, '', '', input.climbed);
          // detail: what the agent saw in T3 (its refusal raw, which the hub words plainly)
          if (halt && halt.state !== run.halt?.state) {
            yield* issues.log(issue.id, 'halt', by, run.halt?.state ?? '', halt.state, halt.why);
          }
          // the notice that it is done quotes the comment the agent's last word becomes (controller.ts posts it)
          const said = input.said ? saidCommentId(run.id, run.attempt) : undefined;
          if ((yield* current.runOf(issue))?.id === run.id) {
            yield* following.follow(issue, board, input.stage, by, said);
          }
          if (input.stage === 'merged' || input.stage === 'done') yield* card.released(issue.id);
          const owner = yield* access.ownerOf(agent);
          if (ask && owner && (run.ask?.kind !== ask.kind || run.ask.text !== ask.text)) {
            yield* issues.log(issue.id, 'asked', by, '', '', `${ask.kind}: ${clipWords(ask.text, 300)}`);
            yield* notices.addNotice({ person: owner, board, issue, kind: 'ask', by: { kind: 'agent', agent } });
          }
          if (over) yield* card.nextWaiting(agent, board);
          if (over) yield* card.pickUp(board.id);
        }),
    } satisfies RunsReportService['Service'];
  });

  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(
      Layer.mergeAll(
        RunsViewService.layer,
        RunsCurrentService.layer,
        RunsFollowService.layer,
        RunsRequestsService.layer,
        RunsCardService.layer,
        CommentsRepository.layer,
      ),
    ),
  );
}
