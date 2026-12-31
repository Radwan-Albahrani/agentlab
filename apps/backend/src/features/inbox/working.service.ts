// Home's "Working now" and Activity's ended runs, as Docket knows them: what runs on every board the person is on, their
// companions still to answer, and how their own agents' runs ended.
import type { docket, EndedRun, WorkingMention, WorkingRun } from '@agentlab/core/docket';
import type { Output } from '@agentlab/core';
import { Context, Effect, Layer } from 'effect';
import { BoardsAccessService, BoardsService, type BoardRow } from '@/features/boards/index.ts';
import { identifier, IssuesReadService, IssuesService, type IssueRow } from '@/features/issues/index.ts';
import { MentionsViewRepository } from '@/features/mentions/index.ts';
import { RunsViewService, type RunRow } from '@/features/runs/index.ts';

const ENDED_SHOWN = 100;

export class InboxWorkingService extends Context.Service<
  InboxWorkingService,
  {
    readonly working: (email: string) => Effect.Effect<Output<typeof docket.working>>;
    readonly ended: (email: string) => Effect.Effect<Output<typeof docket.ended>>;
  }
>()('agentlab/inbox/InboxWorkingService') {
  static readonly make = Effect.gen(function* make() {
    const access = yield* BoardsAccessService;
    const boards = yield* BoardsService;
    const issues = yield* IssuesService;
    const reads = yield* IssuesReadService;
    const runs = yield* RunsViewService;
    const mentions = yield* MentionsViewRepository;

    // an issue on a board the person is on, with that board; undefined when it is not theirs to see
    const seen = (email: string, id: string) =>
      Effect.gen(function* seeing() {
        const issue = yield* issues.byId(id);
        const board = issue && (yield* boards.byId(issue.board));
        if (!issue || !board || issue.archived || board.archived) return undefined;
        return (yield* boards.roleOn(board, email)) ? { issue, board } : undefined;
      });

    const runsNow = (email: string) =>
      Effect.gen(function* runsNow() {
        const mine = yield* access.agentsOf(email);
        // the person's own also as asked to resume, which their agent has not reported yet
        const found = [...runs.running(), ...runs.ofAgents(mine, ['queued'])];
        const newest = new Map<string, RunRow>();
        for (const r of found) {
          const before = newest.get(r.issue);
          if (!before || r.started > before.started) newest.set(r.issue, r);
        }
        const list: { run: RunRow; issue: IssueRow; board: BoardRow }[] = [];
        for (const run of newest.values()) {
          const at = yield* seen(email, run.issue);
          if (at) list.push({ run, ...at });
        }
        if (!list.length) return [];
        const got = yield* reads.lookups(list.map((x) => x.issue));
        const out: WorkingRun[] = [];
        for (const x of list) {
          out.push({ run: x.run.id, card: yield* reads.card(x.issue, x.board, email, got) });
        }
        return out;
      });

    const mentionsNow = (email: string) =>
      Effect.gen(function* mentionsNow() {
        const out: WorkingMention[] = [];
        for (const m of yield* mentions.openOf(email)) {
          const at = yield* seen(email, m.issue);
          if (!at) continue;
          out.push({
            id: m.id,
            identifier: identifier(at.board, at.issue),
            title: at.issue.title,
            agent: m.agent,
            companion: m.companion,
            thread: m.thread,
            started: m.state === 'started',
            asked: m.asked,
          });
        }
        return out;
      });

    return {
      working: (email) =>
        Effect.gen(function* working() {
          return { runs: yield* runsNow(email), mentions: yield* mentionsNow(email) };
        }),
      ended: (email) =>
        Effect.gen(function* ended() {
          const mine = yield* access.agentsOf(email);
          const out: EndedRun[] = [];
          for (const r of runs.ofAgents(mine, ['merged', 'done', 'stopped', 'failed'])) {
            if (out.length >= ENDED_SHOWN) break;
            const at = yield* seen(email, r.issue);
            const stage = r.stage as EndedRun['stage'];
            if (at)
              out.push({
                identifier: identifier(at.board, at.issue),
                title: at.issue.title,
                agent: r.agent,
                stage,
                at: r.updated,
              });
          }
          return { runs: out };
        }),
    } satisfies InboxWorkingService['Service'];
  });

  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(MentionsViewRepository.layer));
}
