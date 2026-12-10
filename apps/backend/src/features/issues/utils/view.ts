// An issue as people see it: its card on a board, and the issue whole with its comments, history, relations and links.
import { RUNNING, actorKey } from '@agentlab/core/docket-model';
import type { Issue, IssueCard } from '@agentlab/core/docket';
import type { Ctx } from '@/entry/docket/ctx.ts';
import { ownerOf, type BoardRow, type PersonWho, type StatusOf } from '@/features/boards/index.ts';
import type { RunRow } from '@/features/runs/index.ts';
import type { IssueRow, LinkRow } from '@/features/issues/types.ts';
import { actorName, historyOf } from './history.ts';
import { identifier } from './identifier.ts';
import { duplicatesOf, issueFor, linksOf, refView, relationsOf } from './issues.ts';

// What cards read besides their issue rows, read once for all of them.
export interface Lookups {
  kids: Map<string, string[]>; // by parent: its children's statuses (not archived)
  blockers: Map<string, string[]>;
  runs: Map<string, RunRow>;
  links: Map<string, LinkRow[]>;
  comments: Map<string, number>;
  duplicates: Map<string, string>;
  names: Map<string, string>; // by assignee's actor key
  statusOf: StatusOf;
}

export function lookups(ctx: Ctx, list: IssueRow[]): Lookups {
  const ids = list.map((i) => i.id);
  const kids = new Map<string, string[]>();
  for (const k of ctx.issues.statusesUnder(ids)) kids.set(k.parent, [...(kids.get(k.parent) ?? []), k.status]);
  const names = new Map<string, string>();
  for (const i of list) {
    if (i.assignee && !names.has(actorKey(i.assignee))) names.set(actorKey(i.assignee), actorName(ctx, i.assignee));
  }
  return {
    kids,
    blockers: ctx.above.waitingOnAll(ctx, ids),
    runs: ctx.above.runsOf(ctx, list),
    links: ctx.issues.linksOf(ids),
    comments: ctx.comments.counts(ids),
    duplicates: duplicatesOf(ctx, ids),
    names,
    statusOf: ctx.boards.statusLookup([...new Set(list.map((i) => i.board))]),
  };
}

// One issue's card; a board passes `got`, the lookups of all its issues.
export function card(
  ctx: Ctx,
  issue: IssueRow,
  board: BoardRow,
  viewer: string,
  got: Lookups = lookups(ctx, [issue]),
): IssueCard {
  const kids = got.kids.get(issue.id) ?? [];
  const blockers = got.blockers.get(issue.id) ?? [];
  const run = got.runs.get(issue.id);
  const links = got.links.get(issue.id) ?? [];
  const prLink = links.find((l) => l.pr);
  const done = (status: string) => ctx.above.closed(ctx, { board: issue.board, status }, got.statusOf);
  const owner = issue.assignee?.kind === 'agent' ? issue.assignee.agent : (run?.agent ?? '');
  const ownerEmail = ownerOf(ctx, owner) ?? '';
  const ask =
    issue.start?.state === 'ask'
      ? {
          kind: 'start' as const,
          text: issue.start.about ? ctx.above.startWhy(ctx, issue.start.about) : issue.start.why,
          at: issue.start.at,
          to: ownerEmail,
          mergeAt: 0,
        }
      : run?.ask && RUNNING.includes(run.stage)
        ? { kind: run.ask.kind, text: run.ask.text, at: run.ask.at, to: ownerEmail, mergeAt: run.mergeAt }
        : null;
  const note =
    issue.start?.state === 'wip' || issue.start?.state === 'blocked'
      ? issue.start.why
      : run?.stage === 'merge_ok' && board.pipeline.merge === 'never'
        ? `Ready to merge: merge it on GitHub (${run.pr?.url ?? ''}).`
        : (run?.detail ?? '');
  const wait =
    issue.start?.state === 'wip'
      ? { why: 'slot' as const, until: 0, ahead: ctx.above.slotsAhead(ctx, issue) }
      : run && RUNNING.includes(run.stage)
        ? run.wait // a queued run's wait, or the usage limit holding a running run's chat
        : null;
  return {
    id: issue.id,
    board: board.id,
    identifier: identifier(board, issue),
    number: issue.number,
    title: issue.title,
    status: issue.status,
    position: issue.position,
    priority: issue.priority,
    labels: issue.labels,
    project: issue.project,
    assignee: issue.assignee,
    assigneeName: issue.assignee ? (got.names.get(actorKey(issue.assignee)) ?? '') : (issue.linearAssignee?.name ?? ''),
    linearAssignee: issue.assignee ? null : issue.linearAssignee,
    mine:
      issue.assignee?.kind === 'person'
        ? issue.assignee.email === viewer
        : issue.assignee?.kind === 'agent' && ownerOf(ctx, issue.assignee.agent) === viewer,
    estimate: issue.estimate,
    due: issue.due,
    parent: issue.parent,
    children: [kids.filter(done).length, kids.length],
    comments: got.comments.get(issue.id) ?? 0,
    blocked: blockers.length > 0,
    waitingOn: blockers,
    closed: done(issue.status),
    duplicateOf: got.duplicates.get(issue.id) ?? '',
    cycle: issue.cycle,
    milestone: issue.milestone,
    links: links.length,
    creator: issue.creator,
    stage: run?.stage ?? null,
    halt: run?.halt ? { state: run.halt.state, why: run.halt.why } : null,
    resume: ctx.above.resumeOf(run),
    ask,
    pr: run?.pr ?? (prLink?.pr ? { repo: prLink.pr.repo, number: prLink.pr.number, url: prLink.url } : null),
    note,
    wait,
    picked: run?.picked ?? '',
    ran: run?.updated ?? null,
    waitsOn: ctx.above.waitsOn(ctx, issue, run, viewer, board),
    linear: { key: issue.linearKey, url: issue.linearUrl, synced: issue.linearSync.state },
    archived: issue.archived,
    created: issue.created,
    updated: issue.updated,
    entered: issue.entered,
  };
}

export async function issueView(ctx: Ctx, who: PersonWho, ref: string): Promise<Issue> {
  const { issue, board } = issueFor(ctx, who, ref, 'read');
  return {
    issue: {
      ...card(ctx, issue, board, who.email),
      body: issue.body,
      subscribed: ctx.issues.subscribed(issue.id, who.email),
    },
    comments: ctx.above.commentsOf(ctx, issue.id, `person:${who.email}`),
    history: historyOf(ctx, issue.id),
    relations: relationsOf(ctx, issue.id),
    parentRef: issue.parent || issue.linearParent ? refView(ctx, issue.parent, issue.linearParent) : null,
    links: linksOf(ctx, issue.id),
    children: ctx.issues.childrenOf(issue.id),
    mentions: ctx.above.mentionsOf(ctx, issue.id),
    jobs: await ctx.jobs.ofIssue(issue.id),
  };
}
