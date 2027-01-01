// One change to one issue, as update_issue and update_issues make it: its fields, part of its description, its status,
// links and a comment. Everything is checked before anything changes.
import { Context, Effect, Layer } from 'effect';
import { BoardsService, ownAgentsBoard, whoKey, type AgentWho, type BoardRow } from '@/features/boards/index.ts';
import { CommentsEditService } from '@/features/comments/index.ts';
import { IssuesEditService, IssuesService, type IssueRow } from '@/features/issues/index.ts';
import type { Tool } from '@agentlab/core/docket-model';
import { DocketMcpChatService } from './chat.service.ts';
import { McpRefused } from './errors.ts';
import { DocketMcpFieldsService } from './fields.service.ts';
import { DocketMcpRunsService } from './runs.service.ts';
import { DocketMcpScopeService } from './scope.service.ts';
import { str, type Args } from './utils/args.ts';
import { edited, type TextEdit } from './utils/description.ts';
import { noStatus, statusMeant } from './utils/statuses.ts';
import { grantsSay } from './utils/tool.ts';

export class DocketMcpUpdateService extends Context.Service<DocketMcpUpdateService>()(
  'agentlab/docket-mcp/DocketMcpUpdateService',
  {
    make: Effect.gen(function* make() {
      const boards = yield* BoardsService;
      const comments = yield* CommentsEditService;
      const edit = yield* IssuesEditService;
      const allIssues = yield* IssuesService;
      const fields = yield* DocketMcpFieldsService;
      const runs = yield* DocketMcpRunsService;
      const scope = yield* DocketMcpScopeService;
      const chat = yield* DocketMcpChatService;

      // `here` sets the status and the assignee itself
      const hereAlone = (args: Args) =>
        str(args, 'status') || str(args, 'before') || args['assignee'] !== undefined
          ? new McpRefused({ message: '`here` sets the status and the assignee itself: leave them out.' })
          : Effect.void;

      // On the agent's owner's agents' board nothing gets past what waits on the owner; other boards as they were.
      const notHeld = (who: AgentWho, issue: IssueRow, board: BoardRow) =>
        Effect.gen(function* notHeld() {
          if (!ownAgentsBoard(who, board)) return;
          const hold = yield* runs.held(issue);
          if (hold) return yield* new McpRefused({ message: hold });
        });

      // the arguments with the description as its edits leave it
      const described = (args: Args, issue: IssueRow): Effect.Effect<Args, McpRefused> => {
        const edits = (args['description_edits'] as TextEdit[] | undefined) ?? [];
        const append = str(args, 'description_append');
        if (!edits.length && !append) return Effect.succeed(args);
        if (args['description'] !== undefined) {
          return Effect.fail(new McpRefused({ message: 'Give the whole description or its edits, not both.' }));
        }
        const out = edited(issue.body, edits, append);
        return 'why' in out
          ? Effect.fail(new McpRefused({ message: out.why }))
          : Effect.succeed({ ...args, description: out.text });
      };

      const update = (who: AgentWho, given: Args, grants: ReadonlySet<Tool>) =>
        Effect.gen(function* update() {
          const { issue, board } = yield* scope.issueOf(who, given, 'issue', 'work');
          const args = yield* described(given, issue);
          const here = args['here'] === true;
          if (here) yield* hereAlone(args);
          const moving = str(args, 'status') !== '' || str(args, 'before') !== '';
          const changes = yield* fields.fieldsOf(who, board, args, issue);
          const editing = Object.keys(changes).length > 0;
          const links = ((args['links'] as string[] | undefined) ?? []).map((l) => l.trim()).filter(Boolean);
          const comment = str(args, 'comment');
          if (!moving && !editing && !here && !links.length && !comment) {
            return yield* new McpRefused({ message: 'Nothing to change.' });
          }
          if ((moving || here) && !grants.has('move_issue')) {
            return yield* new McpRefused({ message: `Its status: ${grantsSay('move_issue')}.` });
          }
          if ((editing || here || links.length) && !grants.has('update_issue')) {
            return yield* new McpRefused({ message: `Its fields: ${grantsSay('update_issue')}.` });
          }
          if (comment && !grants.has('comment')) {
            return yield* new McpRefused({ message: `Its comment: ${grantsSay('comment')}.` });
          }
          const rows = moving ? yield* boards.statuses(board.id) : [];
          const named = str(args, 'status');
          const status = named ? statusMeant(rows, named) : rows.find((s) => s.id === issue.status);
          if (moving && !status) return yield* new McpRefused({ message: noStatus(rows, named) });
          if (moving && (yield* runs.running(issue))) {
            return yield* new McpRefused({ message: 'An agent is working on it: only its owner moves it now.' });
          }
          if (moving || changes.assignee !== undefined) yield* notHeld(who, issue, board);
          const before = str(args, 'before') ? (yield* scope.issueOf(who, args, 'before')).issue.id : undefined;
          let now = here ? yield* chat.take(who, issue, board) : issue;
          if (editing) now = yield* edit.applyEdit(who, now, board, changes, whoKey(who));
          for (const url of links) yield* edit.addLink(who, now.id, url, '');
          if (comment) yield* comments.comment(who, now.id, comment);
          if (status) now = yield* edit.moveIssue(who, now.id, status.id, before);
          return { issue: (yield* allIssues.find(now.id)) ?? now, board };
        });

      return { hereAlone, notHeld, update };
    }),
  },
) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(
      Layer.mergeAll(
        DocketMcpFieldsService.layer,
        DocketMcpRunsService.layer,
        DocketMcpChatService.layer,
        DocketMcpScopeService.layer,
      ),
    ),
  );
}
