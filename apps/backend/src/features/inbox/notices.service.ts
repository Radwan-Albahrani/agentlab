// A person's Docket inbox: mentions, replies on issues they follow, issues they follow done or canceled, issues
// assigned to them or their agents, asks from their agents' runs, invitations. Each new notice is also a `notify` job
// to the hub (counts and identifiers only). The parts of the service that are not on Effect yet are reached through the
// Ctx each call is given.
import { NOTICES_SHOWN, NOTICES_SHOWN_DAYS, type docket } from '@agentlab/core/docket';
import type { Output } from '@agentlab/core';
import { isClosedType, RUNNING, stuckQueued, type Actor } from '@agentlab/core/docket-model';
import { Context, Effect, Layer } from 'effect';
import type { Ctx } from '@/entry/docket/ctx.ts';
import { BoardsAccessService, type BoardRow } from '@/features/boards/index.ts';
import { identifier, keyOf, type IssueRow } from '@/features/issues/index.ts';
import { InboxNoticesRepository } from './notices.repository.ts';
import { actorOf, noticeView, type NoticeKind } from './utils/notices.ts';

type Needs = Output<typeof docket.needs>;
const DAY_MS = 86_400_000;

// A notice to add: for whom, about what, and by whom.
export interface NewNoticeInput {
  person: string;
  board: BoardRow;
  issue: IssueRow | null;
  kind: NoticeKind;
  by: Actor | string;
  comment?: string;
  canceled?: boolean;
}

export class InboxNoticesService extends Context.Service<
  InboxNoticesService,
  {
    // their notices that count: an ask counts while its ask is open (answering it anywhere clears it)
    readonly unreadOf: (ctx: Ctx, email: string) => Effect.Effect<number>;
    // a notice for `person`, unless they did it themselves; the hub hears of it through a notify job
    readonly addNotice: (ctx: Ctx, n: NewNoticeInput) => Effect.Effect<void>;
    readonly followers: (issue: string) => Effect.Effect<string[]>;
    // an issue moved into a done or canceled status (not from another of the same type): a status notice for each
    // follower who can still read it, never whoever moved it
    readonly tellClosed: (
      ctx: Ctx,
      issue: IssueRow,
      board: BoardRow,
      from: { type: string } | undefined,
      to: { type: string },
      by: string,
    ) => Effect.Effect<void>;
    readonly docketInbox: (ctx: Ctx, email: string, limit?: number) => Effect.Effect<Output<typeof docket.inbox>>;
    // one of the person's notices read or unread again; false when it isn't theirs
    readonly markNotice: (email: string, id: number, read: boolean) => Effect.Effect<boolean>;
    // one of the person's notices taken out of their inbox; false when it isn't theirs
    readonly dismissNotice: (email: string, id: number) => Effect.Effect<boolean>;
    readonly readInbox: (email: string, issue?: string) => Effect.Effect<number>;
    // Home's Needs-you rows, one per thing: what their agents' issues ask of them, their newest notices (asks are rows
    // of their own), failed calls to their agents, and their queued runs that are stuck
    readonly docketNeeds: (ctx: Ctx, email: string) => Effect.Effect<Omit<Needs, 'resumes'>>;
  }
>()('agentlab/inbox/InboxNoticesService', {
  make: Effect.gen(function* make() {
    const repo = yield* InboxNoticesRepository;
    const access = yield* BoardsAccessService;
    // whether the issue still asks its agent's owner: a start waiting for their OK, or its running run's ask
    const stillAsks = (ctx: Ctx, issue: string) =>
      Effect.gen(function* asking() {
        if (yield* repo.startAsks(issue)) return true;
        return ctx.runs.ofIssues([issue]).some((r) => r.ask !== null && RUNNING.includes(r.stage));
      });
    const unreadOf = (ctx: Ctx, email: string) =>
      Effect.gen(function* unread() {
        const asks = yield* repo.unreadAskIssues(email);
        let open = 0;
        for (const issue of asks) if (issue !== null && (yield* stillAsks(ctx, issue))) open++;
        return (yield* repo.unreadOthers(email)) + open;
      });
    const addNotice = (ctx: Ctx, n: NewNoticeInput) =>
      Effect.gen(function* adding() {
        const by = keyOf(n.by);
        if (by === `person:${n.person}`) return;
        const id = yield* repo.insert({
          person: n.person,
          board: n.issue ? null : n.board.id, // an issue's notice finds its board through the issue, which may move
          issue: n.issue?.id ?? null,
          kind: n.kind,
          comment: n.comment ?? '',
          canceled: n.canceled ?? false,
          by,
          at: ctx.now(),
        });
        yield* Effect.promise(() =>
          ctx.jobs.notify({
            person: n.person,
            kind: n.kind,
            issue: n.issue ? identifier(n.board, n.issue) : '',
            board: n.board.key,
            notice: id,
          }),
        );
      });
    const quoted = (id: string) => (id ? repo.comment(id) : Effect.succeed(undefined));
    // an issue as a Needs-you row names it: identifier, board key and title ('' when it is gone)
    const needIssue = (id: string) =>
      Effect.map(repo.needIssue(id), (found) =>
        found ? { issue: identifier({ key: found.board }, found), board: found.board, title: found.title } : undefined,
      );
    // what their agents' issues ask of them: each running run's ask, and each start waiting for their OK
    const asksOf = (ctx: Ctx, mine: string[]) =>
      Effect.gen(function* asks() {
        if (!mine.length) return [];
        const out: Needs['asks'] = [];
        const asking = ctx.runs.ofAgents(mine).filter((r) => r.ask !== null && RUNNING.includes(r.stage));
        for (const r of asking) {
          const about = yield* needIssue(r.issue);
          if (!about || !r.ask) continue;
          const by = actorOf(ctx, `agent:${r.agent}${r.companion ? `/${r.companion}` : ''}`);
          out.push({ ...about, kind: r.ask.kind, text: r.ask.text, by, pr: r.pr ?? null, at: r.ask.at });
        }
        for (const i of yield* repo.startsOf(mine)) {
          const about = yield* needIssue(i.id);
          if (!about) continue;
          const by = actorOf(ctx, `agent:${i.agent}${i.companion ? `/${i.companion}` : ''}`);
          out.push({ ...about, kind: 'start', text: i.why, by, pr: null, at: i.at });
        }
        return out.sort((x, y) => x.at - y.at);
      });
    const viewsOf = (ctx: Ctx, rows: Parameters<typeof noticeView>[1][]) =>
      Effect.forEach(rows, (n) => Effect.map(quoted(n.comment), (said) => noticeView(ctx, n, said)));
    const followers = (issue: string) => repo.followers(issue);
    return {
      unreadOf,
      addNotice,
      followers,
      tellClosed: (ctx, issue, board, from, to, by) =>
        Effect.gen(function* closed() {
          if (!isClosedType(to.type) || from?.type === to.type) return;
          for (const email of yield* followers(issue.id)) {
            const reads = yield* Effect.orDie(access.canRead({ kind: 'person', email, admin: false }, issue));
            if (!reads) continue;
            yield* addNotice(ctx, {
              person: email,
              board,
              issue,
              kind: 'status',
              by,
              canceled: to.type === 'canceled',
            });
          }
        }),
      docketInbox: (ctx, email, limit = 100) =>
        Effect.gen(function* inbox() {
          const rows = yield* repo.newest(email, limit);
          return { unread: yield* unreadOf(ctx, email), items: yield* viewsOf(ctx, rows) };
        }),
      markNotice: repo.mark,
      dismissNotice: repo.dismiss,
      readInbox: repo.readAll,
      docketNeeds: (ctx, email) =>
        Effect.gen(function* needs() {
          const mine = yield* access.agentsOf(email);
          const since = ctx.now() - NOTICES_SHOWN_DAYS * DAY_MS;
          const shown = yield* repo.shown(email, since, NOTICES_SHOWN);
          const failed = mine.length ? yield* Effect.promise(() => ctx.jobs.failedFor(mine)) : [];
          const asks = yield* asksOf(ctx, mine);
          const unread = yield* unreadOf(ctx, email);
          const notices = yield* viewsOf(ctx, shown);
          const failures: Needs['failed'] = [];
          for (const j of failed) {
            const about = yield* needIssue(j.issue);
            if (!about) continue;
            const reason = j.view.failedReason ?? 'It ran out of tries.';
            const at = j.view.finishedAt ?? j.view.createdAt;
            failures.push({ ...about, job: j.view.id, what: j.view.title, reason, agent: j.agent, at });
          }
          const now = ctx.now();
          const stuck: Needs['stuck'] = [];
          for (const r of mine.length ? ctx.runs.ofAgents(mine, ['queued']).filter((x) => stuckQueued(x, now)) : []) {
            const about = yield* needIssue(r.issue);
            if (about) stuck.push({ ...about, agent: r.agent, at: r.updated });
          }
          return { asks, unread, notices, failed: failures, stuck };
        }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(InboxNoticesRepository.layer));
}
