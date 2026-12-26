// No dead cards: a card a chat is on goes back to not started once that chat was deleted or archived, or nothing moved
// on either for a week. Each agent is asked about its chats over its link; an agent that can't say changes nothing.
import type { toAgent } from '@agentlab/core/docket-link';
import { Context, Effect, Layer } from 'effect';
import { sql } from 'drizzle-orm';
import type { z } from 'zod';
import { DocketBase } from '@/core/docket-base.ts';
import { BoardsAccessService, BoardsService } from '@/features/boards/index.ts';
import { CommentsEditService } from '@/features/comments/index.ts';
import {
  chatOf,
  chatOn,
  issues as issueTable,
  IssuesEditService,
  IssuesService,
  type CardChat,
  type IssueRow,
} from '@/features/issues/index.ts';
import { RunsViewService } from '@/features/runs/index.ts';
import { AgentLinkService } from './service.ts';

export const QUIET_MS = 7 * 86_400_000;

type State = z.infer<typeof toAgent.chats.output>['chats'][number];

export class AgentLinkChatsService extends Context.Service<
  AgentLinkChatsService,
  { readonly sweep: Effect.Effect<void> }
>()('agentlab/agent-link/AgentLinkChatsService') {
  static readonly make = Effect.gen(function* make() {
    const { now, log } = yield* DocketBase;
    const access = yield* BoardsAccessService;
    const boards = yield* BoardsService;
    const comments = yield* CommentsEditService;
    const edit = yield* IssuesEditService;
    const issues = yield* IssuesService;
    const links = yield* AgentLinkService;
    const runs = yield* RunsViewService;

    // the live cards that have a chat's link
    const marked = Effect.gen(function* marked() {
      const rows = yield* issues.where(
        sql`${issueTable.archived} = 0 and ${issueTable.id} in
          (select issue from links where gone = 0 and url like 't3code://threads/%')`,
      );
      const theirs = yield* issues.linksOf(rows.map((i) => i.id));
      const latest = runs.latest(rows.map((i) => i.id));
      return rows.flatMap((issue) => {
        const had = theirs.get(issue.id) ?? [];
        const run = latest.get(issue.id);
        const chat = chatOf(had, run);
        return chat ? [{ issue, chat, links: had, run }] : [];
      });
    });

    // what an agent says of these chats; none when it can't say (unlinked, older, or its T3 unreadable)
    const statesOf = (agent: string, threads: string[]) =>
      links.clientOf(agent).pipe(
        Effect.flatMap((client) => Effect.tryPromise(() => client.chats({ threads }))),
        Effect.map((said) => new Map(said.chats.map((c) => [c.thread, c]))),
        Effect.catch((error) =>
          Effect.sync(() => {
            log.warn(`${agent} can’t say what its cards’ chats are up to: ${String(error)}`);
            return new Map<string, State>();
          }),
        ),
      );

    const unlink = (issue: IssueRow, chat: CardChat) =>
      Effect.gen(function* unlink() {
        yield* issues.dropLinkEntry(chat.id);
        yield* issues.log(issue.id, 'unlinked', `agent:${chat.agent}`, 'Chat', '', chat.url);
      });

    // back to not started, never to Ready: a run would start there
    const release = (issue: IssueRow, chat: CardChat, why: string, gone: boolean) =>
      Effect.gen(function* release() {
        const owner = yield* access.ownerOf(chat.agent);
        const board = yield* access.boardOf(issue);
        const all = yield* boards.statuses(board.id);
        const to =
          all.find((s) => s.type === 'unstarted' && s.role !== 'ready') ?? all.find((s) => s.role === 'backlog');
        if (!owner || !to) return;
        const who = { kind: 'agent' as const, agent: chat.agent, owner };
        const where = gone ? '' : ` [Open the chat](${chat.url})`;
        // said while the link is still on it, so it tells nobody
        yield* comments.comment(who, issue.id, `Back to ${to.name}: ${why}.${where}`);
        yield* edit.applyMove(who, yield* issues.get(issue.id), board, to.id, undefined, `agent:${chat.agent}`);
        yield* unlink(issue, chat);
      });

    const sweep = Effect.gen(function* sweep() {
      const asked = new Map<string, Set<string>>();
      for (const { chat } of yield* marked) {
        asked.set(chat.agent, (asked.get(chat.agent) ?? new Set()).add(chat.thread));
      }
      for (const [agent, threads] of asked) {
        const states = yield* statesOf(agent, [...threads]);
        // read again: a card may have changed while its agent answered
        for (const card of yield* marked) {
          const { issue, chat } = card;
          const state = chat.agent === agent ? states.get(chat.thread) : undefined;
          if (!state) continue;
          const status = yield* boards.status(issue.board, issue.status);
          const held = chatOn(issue, status?.type, card.links, card.run) !== undefined;
          if (!held) {
            // a finished card keeps its chat's link, but not one that leads nowhere
            if (state.state === 'deleted') yield* unlink(issue, chat);
            continue;
          }
          const since = now() - QUIET_MS;
          const quiet =
            !state.busy && state.quietSince > 0 && state.quietSince < since && Math.max(issue.updated, chat.at) < since;
          if (state.state === 'deleted') yield* release(issue, chat, 'its chat was deleted', true);
          else if (state.state === 'archived') yield* release(issue, chat, 'its chat was archived', false);
          else if (quiet) yield* release(issue, chat, 'its chat has been quiet for a week', false);
        }
      }
    }).pipe(Effect.orDie);

    return { sweep } satisfies AgentLinkChatsService['Service'];
  });

  static readonly layer = Layer.effect(this, this.make);
}
