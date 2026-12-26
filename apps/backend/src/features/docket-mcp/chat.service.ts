// `here`: the calling chat does the card's work itself. The card goes to the agent, in progress, with the chat's link on
// it; no run starts (utils in features/issues say when a card counts as a chat's).
import { Context, Effect, Layer } from 'effect';
import { DocketBase } from '@/core/docket-base.ts';
import { newId } from '@/core/utils/ids.ts';
import {
  BoardsService,
  ownAgentsBoard,
  whoKey,
  type AgentWho,
  type BoardForbidden,
  type BoardNotFound,
  type BoardRow,
  type StatusMissing,
} from '@/features/boards/index.ts';
import {
  isChatUrl,
  IssuesEditService,
  IssuesService,
  type IssueForbidden,
  type IssueNotFound,
  type IssueRefused,
  type IssueRow,
} from '@/features/issues/index.ts';
import { McpRefused } from './errors.ts';
import { DocketMcpRunsService } from './runs.service.ts';

export class DocketMcpChatService extends Context.Service<
  DocketMcpChatService,
  {
    // why `here` can't be used by this chat on this board, or nothing
    readonly allowed: (who: AgentWho, board: BoardRow) => Effect.Effect<void, McpRefused>;
    readonly take: (
      who: AgentWho,
      issue: IssueRow,
      board: BoardRow,
    ) => Effect.Effect<
      IssueRow,
      McpRefused | BoardForbidden | BoardNotFound | IssueForbidden | IssueNotFound | IssueRefused | StatusMissing
    >;
  }
>()('agentlab/docket-mcp/DocketMcpChatService') {
  static readonly make = Effect.gen(function* make() {
    const { now } = yield* DocketBase;
    const boards = yield* BoardsService;
    const edit = yield* IssuesEditService;
    const issues = yield* IssuesService;
    const runs = yield* DocketMcpRunsService;

    const allowed = (who: AgentWho, board: BoardRow) => {
      const why = !ownAgentsBoard(who, board)
        ? '`here` is only for your owner’s agents’ board.'
        : !who.chat
          ? '`here` needs a chat of yours: this call came without one.'
          : '';
      return why ? Effect.fail(new McpRefused({ message: why })) : Effect.void;
    };

    // one chat per card: this one's link takes any earlier one's place
    const link = (who: AgentWho, issue: string, url: string) =>
      Effect.gen(function* link() {
        const had = (yield* issues.linksOf([issue])).get(issue) ?? [];
        for (const l of had.filter((x) => isChatUrl(x.url))) yield* issues.dropLinkEntry(l.id);
        yield* issues.addLinkEntry({ id: newId(), issue, url, title: 'Chat', by: whoKey(who), at: now() });
        if (!had.some((l) => l.url === url)) yield* issues.log(issue, 'linked', whoKey(who), '', 'Chat', url);
        yield* issues.save(issue, { updated: now() });
      });

    return {
      allowed,
      take: (who, issue, board) =>
        Effect.gen(function* take() {
          yield* allowed(who, board);
          if (yield* runs.running(issue)) {
            return yield* new McpRefused({ message: 'A run is working on it: leave it to the run.' });
          }
          const hold = yield* runs.held(issue);
          if (hold) return yield* new McpRefused({ message: hold });
          const by = whoKey(who);
          const working = yield* boards.roleStatus(board.id, 'working');
          // moved first: an issue still in Ready would start a run once it is the agent's
          if (issue.status !== working.id) yield* edit.applyMove(who, issue, board, working.id, undefined, by);
          yield* link(who, issue.id, who.chat as string);
          const assignee = { kind: 'agent' as const, agent: who.agent };
          const moved = yield* issues.get(issue.id);
          return yield* edit.applyEdit(
            who,
            moved,
            board,
            { assignee: who.companion ? { ...assignee, companion: who.companion } : assignee },
            by,
          );
        }),
    } satisfies DocketMcpChatService['Service'];
  });

  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(DocketMcpRunsService.layer));
}
