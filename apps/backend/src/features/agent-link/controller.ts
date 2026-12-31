// What the service serves an agent over its link. The agent is whoever the service dialled: nothing in a payload can
// make it speak for another agent.
import { CallError } from '@agentlab/core';
import type { toDocket } from '@agentlab/core/docket-link';
import type { Handlers } from '@agentlab/platform/rpc/link';
import { Context, Effect, Layer } from 'effect';
import { Runner } from '@/core/runner.ts';
import { saidCommentId } from '@/core/utils/docket-runs.ts';
import { BoardsAccessService, BoardsService } from '@/features/boards/index.ts';
import { BuildsDocketController } from '@/features/builds/index.ts';
import { CommentsEditService } from '@/features/comments/index.ts';
import { CompanionsViewService } from '@/features/companions/index.ts';
import { DocketMcpService } from '@/features/docket-mcp/index.ts';
import { chatUrl, IssuesEditService, IssuesService } from '@/features/issues/index.ts';
import { MentionsReportService } from '@/features/mentions/index.ts';
import { RunsCurrentService, RunsReportService, RunsViewService } from '@/features/runs/index.ts';
import { callErrorOf } from './utils/refusal.ts';

export class AgentLinkController extends Context.Service<
  AgentLinkController,
  { readonly handlers: (agent: string) => Handlers<typeof toDocket> }
>()('agentlab/agent-link/AgentLinkController', {
  make: Effect.gen(function* make() {
    const access = yield* BoardsAccessService;
    const boards = yield* BoardsService;
    const builds = yield* BuildsDocketController;
    const comments = yield* CommentsEditService;
    const current = yield* RunsCurrentService;
    const companions = yield* CompanionsViewService;
    const edit = yield* IssuesEditService;
    const issues = yield* IssuesService;
    const mcp = yield* DocketMcpService;
    const mentions = yield* MentionsReportService;
    const runs = yield* RunsReportService;
    const views = yield* RunsViewService;
    const run = yield* Runner;
    // a refusal as the status the agent's call fails with, any other failure as it came
    const refusing = <A>(work: Effect.Effect<A, unknown>): Promise<A> =>
      run.promise(Effect.mapError(work, callErrorOf));
    // the issue of a run with nothing left to do: the agent says why, then cancels it; the same report again adds nothing
    const close = (agent: string, owner: string, runId: string, why: string) =>
      Effect.gen(function* close() {
        const ended = views.reported(runId);
        const issue = ended && (yield* issues.byId(ended.issue));
        if (!issue || (yield* current.runOf(issue))?.id !== runId || ended.stage !== 'stopped') return;
        const canceled = yield* boards.roleStatus(issue.board, 'canceled');
        if (issue.status === canceled.id) return;
        const who = { kind: 'agent' as const, agent, owner };
        const id = `closes-${Bun.hash(`${runId}/${ended.attempt}`).toString(36)}`;
        yield* comments.comment(who, issue.id, why, '', id);
        yield* edit.moveIssue(who, issue.id, canceled.id);
      });
    // a finished run's last word, as its agent's comment on the issue; followers hear it with the issue's done notice,
    // and the same report again finds the comment there
    const say = (agent: string, runId: string, said: string) =>
      Effect.gen(function* say() {
        const ended = views.reported(runId);
        const issue = ended && (yield* issues.byId(ended.issue));
        if (!issue) return;
        const companion = ended.companion ? { companion: ended.companion } : {};
        const author = { kind: 'agent' as const, agent, ...companion };
        yield* comments
          .insertComment(issue, author, said, '', { id: saidCommentId(runId, ended.attempt) })
          .pipe(Effect.catchTag('CommentRefused', () => Effect.void));
      });
    return {
      handlers: (agent) => {
        const owner = Effect.flatMap(access.ownerOf(agent), (found) =>
          found
            ? Effect.succeed(found)
            : Effect.fail(new CallError(403, `${agent} is not an agent of this cluster`, '')),
        );
        return {
          ...builds.handlers(agent),
          mcp: (input) =>
            refusing(
              Effect.gen(function* mcpCall() {
                const who = {
                  kind: 'agent' as const,
                  agent,
                  owner: yield* owner,
                  ...(input.companion ? { companion: input.companion } : {}),
                  ...(input.run ? { run: input.run } : {}),
                  ...(input.thread && input.environment ? { chat: chatUrl(input.environment, input.thread) } : {}),
                };
                return { message: yield* mcp.handle(who, input.thread, input.message) };
              }),
            ),
          companions: (input) =>
            refusing(
              Effect.gen(function* companionsCall() {
                yield* owner;
                companions.setCompanions(agent, input.own, input.companions, input.repos);
                return { ok: true as const };
              }),
            ),
          report: (input) =>
            refusing(
              Effect.gen(function* reportCall() {
                const person = yield* owner;
                yield* runs.report(agent, input);
                if (input.said) yield* say(agent, input.runId, input.said);
                if (input.stage === 'stopped' && input.closes) yield* close(agent, person, input.runId, input.closes);
                return { ok: true as const };
              }),
            ),
          issue: (input) =>
            refusing(
              Effect.gen(function* issueCall() {
                yield* owner;
                return { issue: yield* runs.issueFor(agent, input.id) };
              }),
            ),
          file: (input) =>
            refusing(
              Effect.gen(function* fileCall() {
                yield* owner;
                return { issue: yield* edit.file(agent, input) };
              }),
            ),
          split: (input) =>
            refusing(
              Effect.gen(function* splitCall() {
                yield* owner;
                return yield* edit.split(agent, input);
              }),
            ),
          mention: (input) =>
            refusing(
              Effect.gen(function* mentionCall() {
                yield* owner;
                yield* mentions.report(agent, input);
                return { ok: true as const };
              }),
            ),
        };
      },
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(RunsReportService.layer));
}
