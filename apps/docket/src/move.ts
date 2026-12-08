// Moving issues to another board (a private board's to a team's, say): each gets the target's status of its type, its
// labels (made there when missing), its people where they can be, a new key (the old one still finds it) and keeps its
// comments, relations, links and history. Its Linear link stays when the target syncs Linear (moving it to the
// target's team there); otherwise the Linear issue stays a link on it and the sync of it stops.
import { and, eq } from 'drizzle-orm';
import {
  agentLevel,
  boardFor,
  findBoard,
  roleOn,
  ownerOf,
  whoKey,
  type BoardRow,
  type IssueRow,
  type Who,
} from './access.ts';
import { projectsOf, statusById, statusesOf, takeNumber } from './features/boards/index.ts';
import { DocketError, type Ctx } from './ctx.ts';
import { issueById, NEW_LABEL_COLOR, newId, saveIssue } from './db/rows.ts';
import { issues, labels, links, redirects } from './db/schema.ts';
import { log } from './history.ts';
import { identifier } from './inbox.ts';
import { issueFor } from './features/issues/index.ts';
import { positionBefore } from './positions.ts';
import { isRunning, moved, pickUp, runOf } from './runs.ts';

export interface MoveOutcome {
  issue: string; // the identifier it had
  moved: boolean;
  to: string; // its identifier on the target ('' : not moved)
  why: string; // why not, or what changed on the way
}

function statusIn(ctx: Ctx, from: BoardRow, issue: IssueRow, target: BoardRow): string {
  const was = statusById(ctx, from.id, issue.status);
  const all = statusesOf(ctx, target.id);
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
  const board = findBoard(ctx, ref);
  if (!board || agentLevel(ctx, board, who.agent) !== 'work') {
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
      out.push({ issue: ref, moved: false, to: '', why: error instanceof Error ? error.message : String(error) });
      continue;
    }
    const { issue, board: from } = found;
    const outcome: MoveOutcome = { issue: identifier(from, issue), moved: false, to: '', why: '' };
    out.push(outcome);
    if (from.id === target.id) outcome.why = `It is on ${target.key} already.`;
    else if (isRunning(runOf(ctx, issue))) outcome.why = 'Its agent is working on it: stop the run first.';
    else if (
      issue.linearId &&
      target.linear.on &&
      ctx.db
        .select({ id: issues.id })
        .from(issues)
        .where(and(eq(issues.board, target.id), eq(issues.linearId, issue.linearId)))
        .get()
    ) {
      outcome.why = `${target.key} has it already, from Linear.`;
    } else going.push({ issue, from, outcome });
  }
  const moving = new Set(going.map((g) => g.issue.id));
  const targetLabels = new Map(
    ctx.db
      .select()
      .from(labels)
      .where(eq(labels.board, target.id))
      .all()
      .map((l) => [l.name.toLowerCase(), l.name]),
  );
  const targetProjects = projectsOf(ctx, target.id);
  ctx.db.transaction(() => {
    for (const { issue, from, outcome } of going) {
      const status = statusIn(ctx, from, issue, target);
      const fromLabels = ctx.db.select().from(labels).where(eq(labels.board, from.id)).all();
      const names = issue.labels.map((name) => {
        const known = targetLabels.get(name.toLowerCase());
        if (known) return known;
        const color = fromLabels.find((l) => l.name.toLowerCase() === name.toLowerCase())?.color ?? NEW_LABEL_COLOR;
        ctx.db.insert(labels).values({ id: newId(), board: target.id, name, color }).run();
        targetLabels.set(name.toLowerCase(), name);
        return name;
      });
      const project = projectsOf(ctx, from.id).find((p) => p.id === issue.project);
      const sameName = project && targetProjects.find((p) => p.name.toLowerCase() === project.name.toLowerCase());
      const a = issue.assignee;
      const assignee =
        a && roleOn(ctx, target, a.kind === 'agent' ? (ownerOf(ctx, a.agent) ?? '') : a.email) ? a : null;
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
      saveIssue(ctx.db, issue.id, {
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
              linearSeen: '',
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
      const moved = issueById(ctx.db, issue.id);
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
    const now = issueById(ctx.db, issue.id);
    if (!now) continue;
    if (now.linearSync.state === 'pending') await ctx.jobs.linearPush(target.id, now.id);
    await moved(ctx, now, target, statusById(ctx, target.id, now.status)?.role ?? null, who);
  }
  if (going.length) await pickUp(ctx, target.id);
  return out;
}
