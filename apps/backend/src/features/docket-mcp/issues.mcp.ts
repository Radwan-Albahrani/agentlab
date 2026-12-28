// The issue tools: find and read an issue, create and change one, relate and link it, move it, start work on it. Each is
// a thin wrapper over the issues service's functions people's routes use, scoped to the calling agent.
import { handleOf, type Assignee } from '@agentlab/core/docket-model';
import { Context, Effect, Layer } from 'effect';
import { z } from 'zod';
import {
  BoardsAccessService,
  BoardsService,
  ownAgentsBoard,
  whoKey,
  type AgentWho,
  type BoardRow,
} from '@/features/boards/index.ts';
import { CompanionsViewService } from '@/features/companions/index.ts';
import { identifier, IssuesEditService, IssuesService, type IssueRow } from '@/features/issues/index.ts';
import { DocketMcpChatService } from './chat.service.ts';
import { McpRefused } from './errors.ts';
import { DocketMcpFieldsService } from './fields.service.ts';
import { DocketMcpListService } from './list.service.ts';
import { DocketMcpRunsService } from './runs.service.ts';
import { DocketMcpScopeService } from './scope.service.ts';
import { DocketMcpViewService } from './view.service.ts';
import { FIELDS, FILTERS, HERE, ISSUE, num, str, type Args } from './utils/args.ts';
import { grantsSay, type Def } from './utils/tool.ts';
import { branchName, tidy } from './utils/view.ts';

export class DocketMcpIssuesMcp extends Context.Service<DocketMcpIssuesMcp, { readonly tools: Record<string, Def> }>()(
  'agentlab/docket-mcp/DocketMcpIssuesMcp',
  {
    make: Effect.gen(function* make() {
      const boards = yield* BoardsService;
      const access = yield* BoardsAccessService;
      const companions = yield* CompanionsViewService;
      const edit = yield* IssuesEditService;
      const allIssues = yield* IssuesService;
      const fields = yield* DocketMcpFieldsService;
      const list = yield* DocketMcpListService;
      const runs = yield* DocketMcpRunsService;
      const scope = yield* DocketMcpScopeService;
      const view = yield* DocketMcpViewService;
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

      // An issue on the calling agent's owner's agents' board, which only there these tools touch.
      const mine = (who: AgentWho, args: Args) =>
        Effect.gen(function* mine() {
          const found = yield* scope.issueOf(who, args, 'issue', 'work');
          if (!ownAgentsBoard(who, found.board)) {
            return yield* new McpRefused({
              message: 'Only on your owner’s agents’ board: elsewhere the board’s owner does this in the hub.',
            });
          }
          return found;
        });

      const tools: Record<string, Def> = {
        list_issues: {
          title: 'List issues',
          description:
            'Issues you can see, filtered like Linear: assignee, status or its type, label, project, cycle, priority, blocked, closed, parent, updated since, text. Open ones unless closed or status says; newest first; paged.',
          needs: ['search_issues'],
          input: z.object({
            ...FILTERS,
            assignee: z
              .string()
              .optional()
              .describe(
                "'me', 'none', 'agents', a person's @handle, an agent id, a @companion, or a Linear person's name",
              ),
          }),
          run: (who, args) => list.listIssues(who, args),
        },
        list_my_issues: {
          title: 'List my issues',
          description:
            'The issues assigned to you (in any of your companions’ roles), with the same filters as list_issues.',
          needs: ['search_issues'],
          input: z.object(FILTERS),
          run: (who, args) => list.listIssues(who, { ...args, assignee: 'me' }),
        },
        get_issue: {
          title: 'Get an issue',
          description:
            'The whole issue in one call: description, status and its type, closed, priority, people, labels, project, cycle, parent and sub-issues, relations grouped with their statuses, what it waits on, links and PRs, the agent run, comment threads with replies and reactions, and its recent history.',
          needs: ['get_issue'],
          input: z.object({
            issue: ISSUE,
            comments: z
              .number()
              .int()
              .min(0)
              .max(200)
              .optional()
              .describe('Threads to include, newest kept (default 30)'),
            history: z.number().int().min(0).max(200).optional().describe('History entries, newest first (default 20)'),
          }),
          run: (who, args) =>
            Effect.gen(function* getIssue() {
              const { issue, board } = yield* scope.issueOf(who, args);
              const n = (key: string, fallback: number) => {
                const v = args[key];
                return typeof v === 'number' ? v : fallback;
              };
              return yield* view.whole(who, issue, board, { comments: n('comments', 30), history: n('history', 20) });
            }),
        },
        get_issue_history: {
          title: 'Get an issue’s history',
          description: 'Everything that happened to an issue, newest first: who changed what, moves, relations, runs.',
          needs: ['get_issue'],
          input: z.object({ issue: ISSUE, limit: z.number().int().min(1).max(300).optional().describe('Default 50') }),
          run: (who, args) =>
            Effect.gen(function* getIssueHistory() {
              const { issue, board } = yield* scope.issueOf(who, args);
              return {
                issue: identifier(board, issue),
                history: yield* view.activity(issue, num(args, 'limit', 50, 300)),
              };
            }),
        },
        get_branch_name: {
          title: 'Get the git branch name',
          description: 'The branch to work an issue on, as Linear names it: you/eng-12-its-title.',
          needs: ['get_issue'],
          input: z.object({ issue: ISSUE }),
          run: (who, args) =>
            Effect.map(scope.issueOf(who, args), ({ issue, board }) => ({
              branch: branchName(who, identifier(board, issue), issue.title),
            })),
        },
        create_issue: {
          title: 'Create an issue',
          description:
            'A new issue on one of your boards, in Backlog unless a status is given; under a parent if one is. Unless you name an assignee (or "none"), it is assigned to your owner, or to you on your owner’s agents’ board. On a board synced with Linear it is made in Linear too. The result says who it is assigned to and whether it goes to Linear.',
          needs: ['create_issue'],
          input: z.object({
            board: z.string().optional().describe('A board key; needed when you work on more than one'),
            status: z.string().optional(),
            parent: ISSUE.optional(),
            ...FIELDS,
            title: z.string(),
            here: HERE,
          }),
          run: (who, args) =>
            Effect.gen(function* createIssue() {
              const parent = str(args, 'parent') ? (yield* scope.issueOf(who, args, 'parent', 'work')).issue : null;
              if (args['here'] !== true) return yield* fields.newIssue(who, args, parent);
              yield* hereAlone(args);
              const board = parent ? yield* access.boardOf(parent) : yield* scope.workBoard(who, str(args, 'board'));
              yield* chat.allowed(who, board); // before anything is made
              const working = yield* boards.roleStatus(board.id, 'working');
              const first = { ...args, board: board.key, status: working.name, assignee: 'none' };
              const made = yield* fields.newIssue(who, first, parent);
              const { issue } = yield* scope.issueOf(who, { issue: made['identifier'] }, 'issue', 'work');
              const now = yield* chat.take(who, issue, board);
              return { ...made, ...(yield* view.brief(who, now)) };
            }),
        },
        create_sub_issue: {
          title: 'Create a sub-issue',
          description:
            'A new issue under another, on its board, its project kept. Unless you name an assignee (or "none"), assigned to your owner, or to you on your owner’s agents’ board; made in Linear too on a synced board. The result says who it is assigned to and whether it goes to Linear.',
          needs: ['create_sub_issue'],
          input: z.object({ parent: ISSUE, status: z.string().optional(), ...FIELDS, title: z.string() }),
          run: (who, args) =>
            Effect.gen(function* createSubIssue() {
              const parent = (yield* scope.issueOf(who, args, 'parent', 'work')).issue;
              return yield* fields.newIssue(who, args, parent);
            }),
        },
        update_issue: {
          title: 'Update an issue',
          description:
            'Any of its fields: title, description, status (by name), priority, labels (or add_labels / remove_labels), assignee, estimate, due, project, parent. Cycles and milestones are Linear’s. Not its status while an agent works on it.',
          needs: ['update_issue', 'move_issue'],
          input: z.object({
            issue: ISSUE,
            ...FIELDS,
            status: z.string().optional().describe('A status name (list_statuses)'),
            before: ISSUE.optional().describe('Put it just above this issue in its status'),
            parent: z.string().optional().describe("An issue, or '' for none"),
            add_labels: z.array(z.string()).optional(),
            remove_labels: z.array(z.string()).optional(),
            here: HERE,
          }),
          run: (who, args, grants) =>
            Effect.gen(function* updateIssue() {
              const { issue, board } = yield* scope.issueOf(who, args, 'issue', 'work');
              const here = args['here'] === true;
              if (here) yield* hereAlone(args);
              const moving = str(args, 'status') !== '' || str(args, 'before') !== '';
              const changes = yield* fields.fieldsOf(who, board, args, issue);
              const editing = Object.keys(changes).length > 0;
              if (!moving && !editing && !here) return yield* new McpRefused({ message: 'Nothing to change.' });
              if ((moving || here) && !grants.has('move_issue')) {
                return yield* new McpRefused({ message: `Its status: ${grantsSay('move_issue')}.` });
              }
              if ((editing || here) && !grants.has('update_issue')) {
                return yield* new McpRefused({ message: `Its fields: ${grantsSay('update_issue')}.` });
              }
              const status = moving
                ? str(args, 'status')
                  ? yield* boards.statusByRef(board.id, str(args, 'status'))
                  : yield* boards.status(board.id, issue.status)
                : undefined;
              if (moving && !status) {
                return yield* new McpRefused({
                  message: `No status ${str(args, 'status')}: list_statuses lists them.`,
                });
              }
              if (moving && (yield* runs.running(issue))) {
                return yield* new McpRefused({ message: 'An agent is working on it: only its owner moves it now.' });
              }
              if (moving || changes.assignee !== undefined) yield* notHeld(who, issue, board);
              const before = str(args, 'before') ? (yield* scope.issueOf(who, args, 'before')).issue.id : undefined;
              let now = here ? yield* chat.take(who, issue, board) : issue;
              if (editing) now = yield* edit.applyEdit(who, now, board, changes, whoKey(who));
              if (status) now = yield* edit.moveIssue(who, now.id, status.id, before);
              return yield* view.brief(who, (yield* allIssues.find(now.id)) ?? now);
            }),
        },
        add_relation: {
          title: 'Add a relation',
          description:
            'Relate two issues on one board, as Linear does: this one blocks, is blocked by, is related to, duplicates, or is duplicated by the other.',
          needs: ['link_issues'],
          input: z.object({
            issue: ISSUE,
            type: z.enum(['blocks', 'blocked_by', 'related', 'duplicate_of', 'duplicated_by']),
            to: ISSUE,
          }),
          run: (who, args) =>
            Effect.gen(function* addRelation() {
              const { issue, board } = yield* scope.issueOf(who, args, 'issue', 'work');
              const other = (yield* scope.issueOf(who, args, 'to')).issue;
              const type = str(args, 'type');
              if (type === 'duplicated_by') yield* edit.relate(who, other.id, 'duplicate', issue.id);
              else
                yield* edit.relate(who, issue.id, type === 'duplicate_of' ? 'duplicate' : (type as 'blocks'), other.id);
              return {
                related: `${identifier(board, issue)} ${type.replace('_', ' ')} ${identifier(yield* access.boardOf(other), other)}`,
              };
            }),
        },
        remove_relation: {
          title: 'Remove a relation',
          description: 'Undo a relation between two issues (of the given type, or every one between them).',
          needs: ['link_issues'],
          input: z.object({
            issue: ISSUE,
            to: ISSUE,
            type: z.enum(['blocks', 'blocked_by', 'related', 'duplicate_of', 'duplicated_by']).optional(),
          }),
          run: (who, args) =>
            Effect.gen(function* removeRelation() {
              const { issue, board } = yield* scope.issueOf(who, args, 'issue', 'work');
              const want = str(args, 'to').toUpperCase();
              const other = yield* allIssues.find(str(args, 'to'));
              const type = str(args, 'type').replace(/^duplicate_of$/, 'duplicate');
              const gone = (yield* allIssues.relationsOf(issue.id)).filter(
                (r) =>
                  (r.identifier.toUpperCase() === want || (other && r.issue === other.id)) &&
                  (!type || r.type === type),
              );
              if (!gone.length) {
                return yield* new McpRefused({
                  message: `${identifier(board, issue)} has no such relation to ${str(args, 'to')}.`,
                });
              }
              for (const r of gone) yield* edit.unrelate(who, issue.id, r.id);
              return { removed: gone.map((r) => `${r.type.replace('_', ' ')} ${r.identifier}`) };
            }),
        },
        add_link: {
          title: 'Add a link',
          description:
            'A link on an issue, like Linear’s attachments: a pull request (GitHub PR URLs show their state) or any URL.',
          needs: ['update_issue'],
          input: z.object({ issue: ISSUE, url: z.string(), title: z.string().optional() }),
          run: (who, args) =>
            Effect.gen(function* addIssueLink() {
              const { issue, board } = yield* scope.issueOf(who, args, 'issue', 'work');
              yield* edit.addLink(who, issue.id, str(args, 'url'), str(args, 'title'));
              return { linked: str(args, 'url'), issue: identifier(board, issue) };
            }),
        },
        remove_link: {
          title: 'Remove a link',
          description: 'Take a link off an issue, by its id (get_issue shows it) or its URL.',
          needs: ['update_issue'],
          input: z.object({ issue: ISSUE, link: z.string().describe('Its id or URL') }),
          run: (who, args) =>
            Effect.gen(function* removeIssueLink() {
              const { issue, board } = yield* scope.issueOf(who, args, 'issue', 'work');
              const ref = str(args, 'link');
              const link = ((yield* allIssues.linksOf([issue.id])).get(issue.id) ?? []).find(
                (l) => l.id === ref || l.url === ref,
              );
              if (!link) return yield* new McpRefused({ message: `${identifier(board, issue)} has no link ${ref}.` });
              yield* edit.removeLink(who, issue.id, link.id);
              return { removed: link.url, issue: identifier(board, issue) };
            }),
        },
        move_to_board: {
          title: 'Move to another board',
          description:
            'Move issues to another board you work on: each gets a status of the same type there and a new key (the old one still finds it); comments, relations, links and history stay.',
          needs: ['move_issue'],
          input: z.object({
            issues: z.array(ISSUE).min(1).max(50),
            board: z.string().describe('The board key to move them to'),
          }),
          run: (who, args) =>
            Effect.gen(function* moveToBoard() {
              const refs = (args['issues'] as unknown[]).map(String);
              for (const ref of refs) {
                const found = yield* scope.issueOf(who, { issue: ref }, 'issue', 'work');
                yield* notHeld(who, found.issue, found.board);
              }
              const results = yield* edit.moveIssues(who, refs, str(args, 'board'));
              return { results: results.map((r) => tidy({ issue: r.issue, moved: r.moved, now: r.to, note: r.why })) };
            }),
        },
        start_work: {
          title: 'Start work',
          description:
            "Assign an open, unblocked issue to yourself (in one of your companions' roles with `as`) and put it in Ready; the board's pipeline starts it. On your owner's agents' board a closed issue is reopened.",
          needs: ['start_work'],
          input: z.object({ issue: ISSUE, as: z.string().optional().describe('One of your companions, by handle') }),
          run: (who, args) =>
            Effect.gen(function* startWork() {
              const { issue, board } = yield* scope.issueOf(who, args, 'issue', 'work');
              if (!ownAgentsBoard(who, board) && (yield* runs.closed(issue))) {
                return yield* new McpRefused({ message: 'It is closed (done or canceled): a person reopens it.' });
              }
              yield* notHeld(who, issue, board);
              if (yield* runs.running(issue)) {
                return yield* new McpRefused({ message: 'An agent is already working on it.' });
              }
              const open = yield* view.blockers(who, issue);
              if (open.length) {
                return yield* new McpRefused({
                  message: `It waits on ${open.join(', ')}: it starts once those are closed, not before.`,
                });
              }
              const as = handleOf(str(args, 'as'));
              if (as && !companions.companionsOf([who.agent]).some((c) => c.handle === as)) {
                return yield* new McpRefused({ message: `You have no companion @${as}.` });
              }
              const assignee: Assignee = as
                ? { kind: 'agent', agent: who.agent, companion: as }
                : { kind: 'agent', agent: who.agent };
              const by = `agent:${who.agent}`;
              let now = yield* edit.applyEdit(who, issue, board, { assignee }, by);
              const ready = yield* boards.roleStatus(board.id, 'ready');
              if (now.status !== ready.id) now = yield* edit.applyMove(who, now, board, ready.id, undefined, by);
              return {
                ...(yield* view.brief(who, (yield* allIssues.find(now.id)) ?? now)),
                pipeline: board.pipeline.on ? board.pipeline.start : 'off',
              };
            }),
        },
        stop_work: {
          title: 'Stop work',
          description:
            "Stop the running run of an issue on your owner's agents' board. Its worktree is kept; resume_work goes on with it. When nothing is left to do (fixed already, not a problem), comment why, then move it to Canceled.",
          needs: ['start_work'],
          input: z.object({ issue: ISSUE }),
          run: (who, args) =>
            Effect.gen(function* stopWork() {
              const { issue, board } = yield* mine(who, args);
              return { issue: identifier(board, issue), done: yield* runs.stop(who, issue) };
            }),
        },
        resume_work: {
          title: 'Resume work',
          description:
            "On your owner's agents' board: resume a stopped or failed run where it left off, or try a stuck queued one again. One your owner stopped: only when they ask. With nothing to resume, use start_work.",
          needs: ['start_work'],
          input: z.object({ issue: ISSUE }),
          run: (who, args) =>
            Effect.gen(function* resumeWork() {
              const { issue, board } = yield* mine(who, args);
              return { issue: identifier(board, issue), done: yield* runs.resume(who, issue, board) };
            }),
        },
        answer_run: {
          title: 'Answer a run',
          description:
            "On your owner's agents' board: answer the question a run asks (text), or a run whose chat went quiet (yes nudges it, no stops it). Merges and plans are your owner's, and a run never answers itself.",
          needs: ['start_work'],
          input: z.object({
            issue: ISSUE,
            text: z.string().max(2000).optional().describe('The answer to its question'),
            yes: z.boolean().optional().describe('For a quiet chat: false stops it (default true)'),
          }),
          run: (who, args) =>
            Effect.gen(function* answerRun() {
              const { issue, board } = yield* mine(who, args);
              const done = yield* runs.answer(who, issue, board, args['yes'] !== false, str(args, 'text'));
              return { issue: identifier(board, issue), done };
            }),
        },
        archive_issue: {
          title: 'Archive an issue',
          description:
            "Take an issue off your owner's agents' board (its owner can bring it back); a running run of it stops.",
          needs: ['update_issue'],
          input: z.object({ issue: ISSUE }),
          run: (who, args) =>
            Effect.gen(function* archiveIssue() {
              const { issue, board } = yield* mine(who, args);
              yield* notHeld(who, issue, board);
              yield* edit.archiveIssue(who, issue.id);
              return { archived: identifier(board, issue) };
            }),
        },
      };
      return { tools };
    }),
  },
) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(
      Layer.mergeAll(
        DocketMcpFieldsService.layer,
        DocketMcpListService.layer,
        DocketMcpRunsService.layer,
        DocketMcpChatService.layer,
        DocketMcpScopeService.layer,
        DocketMcpViewService.layer,
      ),
    ),
  );
}
