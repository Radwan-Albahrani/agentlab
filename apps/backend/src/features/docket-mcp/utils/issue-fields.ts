// What an agent's words about an issue become: who it is for, the fields of a change and a new issue.
import type { Assignee } from '@agentlab/core/docket-model';
import { DocketError, type Ctx } from '@/entry/docket/ctx.ts';
import { boardOf, ownerOf } from '@/entry/docket/legacy/boards.ts';
import type { AgentWho, BoardRow } from '@/features/boards/index.ts';
import { createIssue } from '@/entry/docket/legacy/issues.ts';
import type { Fields, IssueRow } from '@/features/issues/index.ts';
import { priorityOf, str, type Args } from './args.ts';
import { issueOf, workBoard } from './scope.ts';
import { brief } from './view.ts';

export function assigneeOf(ctx: Ctx, who: AgentWho, value: unknown): Assignee | null | undefined {
  if (value === undefined) return undefined;
  const ref = (typeof value === 'string' ? value : '').trim().replace(/^@/, '').toLowerCase();
  if (!ref || ref === 'none') return null;
  if (ref === 'me' || ref === who.agent) {
    return who.companion
      ? { kind: 'agent', agent: who.agent, companion: who.companion }
      : { kind: 'agent', agent: who.agent };
  }
  const someone = ctx.people.byHandle(ref);
  if (someone) return { kind: 'person', email: someone.email };
  if (ownerOf(ctx, ref)) return { kind: 'agent', agent: ref };
  const agents = ctx.cluster().agents.map((a) => a.id);
  const companion = ctx.companions.companionsOf(agents).filter((c) => c.handle === ref);
  if (companion.length === 1 && companion[0]) {
    return { kind: 'agent', agent: companion[0].agent, companion: companion[0].handle };
  }
  throw new DocketError(`No one called @${ref}: list_members lists whom issues can be for.`);
}

export function fieldsOf(ctx: Ctx, who: AgentWho, board: BoardRow, args: Args, issue: IssueRow | null): Fields {
  const out: Fields = {};
  if (typeof args['title'] === 'string') out.title = args['title'];
  if (typeof args['description'] === 'string') out.body = args['description'];
  if (typeof args['due'] === 'string') out.due = args['due'];
  const priority = priorityOf(args['priority']);
  if (priority !== undefined) out.priority = priority;
  if (Array.isArray(args['labels'])) out.labels = args['labels'].map(String);
  if (args['estimate'] !== undefined) out.estimate = args['estimate'] as number | null;
  if (typeof args['project'] === 'string') {
    const want = args['project'].trim().toLowerCase();
    out.project =
      ctx.boards.projects(board.id).find((p) => p.name.toLowerCase() === want || p.id === want)?.id ?? args['project'];
  }
  const assignee = assigneeOf(ctx, who, args['assignee']);
  if (assignee !== undefined) out.assignee = assignee;
  if (typeof args['parent'] === 'string') out.parent = args['parent'] ? issueOf(ctx, who, args, 'parent').issue.id : '';
  if (issue && (Array.isArray(args['add_labels']) || Array.isArray(args['remove_labels']))) {
    const gone = new Set(((args['remove_labels'] as unknown[] | undefined) ?? []).map((x) => String(x).toLowerCase()));
    const base = out.labels ?? issue.labels;
    out.labels = [
      ...base.filter((l) => !gone.has(l.toLowerCase())),
      ...((args['add_labels'] as unknown[] | undefined) ?? []).map(String),
    ];
  }
  return out;
}

export async function newIssue(ctx: Ctx, who: AgentWho, args: Args, parent: IssueRow | null) {
  const board = parent ? boardOf(ctx, parent) : workBoard(ctx, who, str(args, 'board'));
  const status = str(args, 'status')
    ? ctx.boards.statusByRef(board.id, str(args, 'status'))
    : ctx.boards.roleStatus(board.id, 'backlog');
  if (!status) throw new DocketError(`No status ${str(args, 'status')}: list_statuses lists them.`);
  const fields = fieldsOf(ctx, who, board, { ...args, parent: undefined }, null);
  // unless it names someone (or 'none'), the issue is for the agent's owner, if they can be assigned on this board
  const owner = ownerOf(ctx, who.agent);
  if (fields.assignee === undefined && owner && ctx.boards.roleOn(board, owner)) {
    fields.assignee = { kind: 'person', email: owner };
  }
  // a board synced with Linear has every issue in Linear, so this one is made there too
  const linear = board.linear.on && Boolean(board.linear.team);
  const made = await createIssue(ctx, who, board, {
    ...(parent ? { project: parent.project } : {}),
    ...fields,
    ...(parent ? { parent: parent.id } : {}),
    title: str(args, 'title'),
    status: status.id,
  });
  const where = linear
    ? 'It is made in Linear too, and gets its Linear key there.'
    : 'Docket only: this board is not synced.';
  return { ...brief(ctx, who, made), in_linear: where };
}
