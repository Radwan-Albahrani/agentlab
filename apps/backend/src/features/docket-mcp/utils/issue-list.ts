// list_issues and list_my_issues: the issues the agent sees, filtered like Linear, ordered and paged.
import { priorityRank } from '@agentlab/core/docket-model';
import { DocketError, type Ctx } from '@/entry/docket/ctx.ts';
import { boardOf } from '@/entry/docket/legacy/boards.ts';
import { assignedTo, type AgentWho } from '@/features/boards/index.ts';
import { identifier, type IssueRow } from '@/features/issues/index.ts';
import { closed, waitingOn } from '@/features/runs/index.ts';
import { cursorOf, num, priorityOf, str, type Args } from './args.ts';
import { issueOf, visible } from './scope.ts';
import { brief, tidy } from './view.ts';

const DAY = 86_400_000;

// A time back from now: an ISO date or time, or a duration such as -P7D, P2W or PT12H.
function sinceOf(ctx: Ctx, text: string): number {
  const d = /^-?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?)?$/i.exec(text);
  if (d && /\d/.test(text)) {
    const [, w = '0', days = '0', h = '0', m = '0'] = d;
    return ctx.now() - (Number(w) * 7 * DAY + Number(days) * DAY + Number(h) * 3_600_000 + Number(m) * 60_000);
  }
  const at = Date.parse(text);
  if (Number.isNaN(at)) throw new DocketError('updated_since is a date (2026-11-30), a time, or a duration (-P7D).');
  return at;
}

function assigneeFilter(ctx: Ctx, who: AgentWho, raw: string): (i: IssueRow) => boolean {
  const ref = raw.trim().replace(/^@/, '').toLowerCase();
  if (ref === 'me') return (i) => assignedTo(i, who.agent);
  if (ref === 'none' || ref === '') return (i) => !i.assignee && !i.linearAssignee;
  if (ref === 'agents') return (i) => i.assignee?.kind === 'agent';
  // a person's handle, an agent's id or a companion's handle may be the same word: any of them matches
  const email = ctx.people.byHandle(ref)?.email;
  return (i) =>
    (i.assignee?.kind === 'person' && i.assignee.email === email) ||
    (i.assignee?.kind === 'agent' && (i.assignee.agent === ref || i.assignee.companion === ref)) ||
    (!i.assignee && i.linearAssignee?.name.toLowerCase() === ref);
}

export function listIssues(ctx: Ctx, who: AgentWho, args: Args) {
  const query = str(args, 'query').toLowerCase();
  const board = str(args, 'board') ? ctx.boards.find(str(args, 'board')) : undefined;
  if (str(args, 'board') && !board) throw new DocketError(`No board ${str(args, 'board')}: list_boards lists yours.`);
  const wantStatus = str(args, 'status').toLowerCase();
  const label = str(args, 'label').toLowerCase();
  const project = str(args, 'project').toLowerCase();
  const cycle = str(args, 'cycle').toLowerCase();
  const priority = priorityOf(args['priority']);
  const parent = str(args, 'parent') ? issueOf(ctx, who, args, 'parent').issue.id : '';
  const since = str(args, 'updated_since') ? sinceOf(ctx, str(args, 'updated_since')) : 0;
  const person = args['assignee'] === undefined ? undefined : assigneeFilter(ctx, who, str(args, 'assignee'));
  const today = new Date(ctx.now()).toISOString().slice(0, 10);
  const found = visible(ctx, who).filter((i) => {
    const b = boardOf(ctx, i);
    const status = ctx.boards.status(b.id, i.status);
    if (board && b.id !== board.id) return false;
    if (wantStatus && status?.name.toLowerCase() !== wantStatus && status?.type !== wantStatus) return false;
    const shut = closed(ctx, i);
    if (args['closed'] === true ? !shut : shut && (args['closed'] === false || !wantStatus)) return false;
    if (label && !i.labels.some((l) => l.toLowerCase() === label)) return false;
    if (project) {
      const p = ctx.boards.projects(b.id).find((x) => x.id === i.project);
      if (!p || (p.name.toLowerCase() !== project && p.id !== project)) return false;
    }
    if (cycle) {
      const c = i.cycle;
      if (!c) return false;
      const current = c.starts.slice(0, 10) <= today && today <= c.ends.slice(0, 10);
      if (!(cycle === 'current' ? current : String(c.number) === cycle || c.name.toLowerCase() === cycle)) return false;
    }
    if (priority !== undefined && i.priority !== priority) return false;
    if (typeof args['blocked'] === 'boolean' && waitingOn(ctx, i.id).length > 0 !== args['blocked']) return false;
    if (parent && i.parent !== parent) return false;
    if (since && i.updated < since) return false;
    if (person && !person(i)) return false;
    if (query && !`${identifier(b, i)} ${i.title} ${i.body}`.toLowerCase().includes(query)) return false;
    return true;
  });
  const order = str(args, 'order_by') || 'updated';
  found.sort((a, b) => {
    if (order === 'priority') return priorityRank(a.priority) - priorityRank(b.priority) || b.updated - a.updated;
    return order === 'created' ? b.created - a.created : b.updated - a.updated;
  });
  const from = cursorOf(args);
  const limit = num(args, 'limit', 25, 100);
  const page = found.slice(from, from + limit);
  const next = from + limit < found.length ? String(from + limit) : '';
  return { issues: page.map((i) => brief(ctx, who, i)), total: found.length, ...tidy({ next_cursor: next }) };
}
