// Moving issues to another board (a private board's to a team's, say): each gets the target's status of its type, its
// labels (made there when missing), its people where they can be, a new key (the old one still finds it) and keeps its
// comments, relations, links and history. Its Linear link stays when the target syncs Linear (moving it to the
// target's team there); otherwise the Linear issue stays a link on it and the sync of it stops.
import { eq } from 'drizzle-orm';
import { errorText } from '@agentlab/platform/utils/text';
import { DocketError, type Ctx } from '@/entry/docket/ctx.ts';
import { newId } from '@/core/utils/ids.ts';
import {
  NEW_LABEL_COLOR,
  boardFor,
  labels,
  ownerOf,
  whoKey,
  type BoardRow,
  type Who,
} from '@/features/boards/index.ts';
import { issues, links, redirects } from '@/features/issues/schema.ts';
import type { IssueRow } from '@/features/issues/types.ts';
import { log } from './history.ts';
import { identifier } from './identifier.ts';
import { issueFor } from './issues.ts';
import { takeNumber } from './number.ts';
import { positionBefore } from './positions.ts';

export interface MoveOutcome {
  issue: string; // the identifier it had
  moved: boolean;
  to: string; // its identifier on the target ('' : not moved)
  why: string; // why not, or what changed on the way
}

function statusIn(ctx: Ctx, from: BoardRow, issue: IssueRow, target: BoardRow): string {
  const was = ctx.boards.status(from.id, issue.status);
  const all = ctx.boards.statuses(target.id);
  const to =
    all.find((s) => was?.role && s.role === was.role) ??
    all.find((s) => s.type === was?.type) ??
    all.find((s) => s.role === 'backlog');
  if (!to) throw new DocketError(`${target.key} has no status to put it in.`);
  return to.id;
}

// The board issues go to: a person's as a member at least, an agent's one its owner gave it to work on.
function targetFor(ctx: Ctx, who: Who, ref: string): BoardRow {
  if (who.kind === 'person') return boardFor(ctx, who, ref, 'member');
  const board = ctx.boards.find(ref);
  if (!board || ctx.boards.agentLevel(board, who.agent) !== 'work') {
    throw new DocketError(`You can't move issues to ${ref}: list_boards lists the boards you work on.`, 403);
  }
  return board;
}

export async function moveIssues(ctx: Ctx, who: Who, refs: string[], targetRef: string): Promise<MoveOutcome[]> {
  const target = targetFor(ctx, who, targetRef);
  const out: MoveOutcome[] = [];
  const going: { issue: IssueRow; from: BoardRow; outcome: MoveOutcome }[] = [];
  for (const ref of refs) {
    let found: { issue: IssueRow; board: BoardRow };
    try {
      found = issueFor(ctx, who, ref, 'work');
    } catch (error) {
      out.push({ issue: ref, moved: false, to: '', why: errorText(error) });
      continue;
    }
    const { issue, board: from } = found;
    const outcome: MoveOutcome = { issue: identifier(from, issue), moved: false, to: '', why: '' };
    out.push(outcome);
    if (from.id === target.id) outcome.why = `It is on ${target.key} already.`;
    else if (ctx.above.isRunning(ctx.above.runOf(ctx, issue)))
      outcome.why = 'Its agent is working on it: stop the run first.';
    else if (issue.linearId && target.linear.on && ctx.issues.ofLinear(target.id, issue.linearId)) {
      outcome.why = `${target.key} has it already, from Linear.`;
    } else going.push({ issue, from, outcome });
  }
  const moving = new Set(going.map((g) => g.issue.id));
  const targetLabels = new Map(ctx.boards.labels(target.id).map((l) => [l.name.toLowerCase(), l.name]));
  const targetProjects = ctx.boards.projects(target.id);
  ctx.db.transaction(() => {
    for (const { issue, from, outcome } of going) {
      const status = statusIn(ctx, from, issue, target);
      const fromLabels = ctx.boards.labels(from.id);
      const names = issue.labels.map((name) => {
        const known = targetLabels.get(name.toLowerCase());
        if (known) return known;
        const color = fromLabels.find((l) => l.name.toLowerCase() === name.toLowerCase())?.color ?? NEW_LABEL_COLOR;
        ctx.db.insert(labels).values({ id: newId(), board: target.id, name, color }).run();
        targetLabels.set(name.toLowerCase(), name);
        return name;
      });
      const project = ctx.boards.projects(from.id).find((p) => p.id === issue.project);
      const sameName = project && targetProjects.find((p) => p.name.toLowerCase() === project.name.toLowerCase());
      const a = issue.assignee;
      const assignee =
        a && ctx.boards.roleOn(target, a.kind === 'agent' ? (ownerOf(ctx, a.agent) ?? '') : a.email) ? a : null;
      const sameTeam = from.linear.on && target.linear.on && from.linear.team === target.linear.team;
      const keepsLinear = issue.linearId !== '' && target.linear.on;
      const parentGoes = !issue.parent || moving.has(issue.parent);
      const oldKey = `${from.key}-${issue.number}`;
      ctx.db
        .insert(redirects)
        .values({ key: oldKey, issue: issue.id })
        .onConflictDoUpdate({ target: redirects.key, set: { issue: issue.id } })
        .run();
      if (issue.linearKey && !keepsLinear) {
        ctx.db
          .insert(redirects)
          .values({ key: issue.linearKey, issue: issue.id })
          .onConflictDoUpdate({ target: redirects.key, set: { issue: issue.id } })
          .run();
        ctx.db
          .insert(links)
          .values({
            id: newId(),
            issue: issue.id,
            url: issue.linearUrl,
            title: `${issue.linearKey} in Linear`,
            by: whoKey(who),
            at: ctx.now(),
          })
          .run();
      }
      const number = takeNumber(ctx, target.id);
      const now = ctx.now();
      ctx.issues.save(issue.id, {
        board: target.id,
        number,
        status,
        position: positionBefore(ctx, target.id, status, undefined, issue.id),
        labels: names,
        project: sameName ? sameName.id : '',
        assignee,
        linearAssignee: sameTeam ? issue.linearAssignee : null,
        parent: parentGoes ? issue.parent : '',
        start: null,
        // Linear's cycle and milestone are kept on the target board's own rows
        cycle: issue.cycle,
        milestone: issue.milestone,
        entered: now,
        updated: now,
        ...(keepsLinear
          ? sameTeam
            ? {}
            : { linearSync: { state: 'pending' as const, note: '' } }
          : {
              linearId: '',
              linearKey: '',
              linearUrl: '',
              linearSeen: 0,
              // a synced board makes every issue in Linear, so one moved in without a Linear issue is made there
              linearSync: {
                state: target.linear.on && target.linear.team ? ('pending' as const) : ('' as const),
                note: '',
              },
            }),
      });
      // its sub-issues that stay behind are no longer under it
      for (const kid of ctx.db.select({ id: issues.id }).from(issues).where(eq(issues.parent, issue.id)).all()) {
        if (!moving.has(kid.id)) ctx.db.update(issues).set({ parent: null }).where(eq(issues.id, kid.id)).run();
      }
      const moved = ctx.issues.byId(issue.id);
      outcome.moved = true;
      outcome.to = moved ? identifier(target, moved) : `${target.key}-${number}`;
      const dropped = [
        !assignee && a ? 'its assignee is not on the board' : '',
        project && !sameName ? `${target.key} has no project ${project.name}` : '',
        issue.linearId && !keepsLinear ? 'its Linear issue stays a link; the sync of it stopped' : '',
      ].filter(Boolean);
      outcome.why = dropped.join('; ');
      log(ctx, issue.id, 'moved_board', whoKey(who), outcome.issue, outcome.to, `from ${from.name} to ${target.name}`);
    }
  });
  for (const { issue, outcome } of going) {
    if (!outcome.moved) continue;
    const now = ctx.issues.byId(issue.id);
    if (!now) continue;
    if (now.linearSync.state === 'pending') await ctx.jobs.linearPush(target.id, now.id);
    await ctx.above.moved(ctx, now, target, ctx.boards.status(target.id, now.status)?.role ?? null, who);
  }
  if (going.length) await ctx.above.pickUp(ctx, target.id);
  return out;
}
