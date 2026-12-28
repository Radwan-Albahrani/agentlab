// What T3's database says of each chat that may be old enough to delete or archive: whose it is by T3's lineage, when it
// last moved, and what of T3's own still needs it.
import { and, eq, inArray, isNull, max, sql } from 'drizzle-orm';
import { Effect } from 'effect';
import { PR_OPEN } from '@agentlab/core/runtime';
import { isRecord } from '@agentlab/platform/utils/json';
import { dbError, epochMs, field, outsideChecks, parentOf, query, SETTLED, type T3, type T3DbError } from './index.ts';
import { Message, Request, Run, ScheduledTask, Thread } from './schema.ts';
import { PULL_MS, waitingOn } from './waiting.ts';

export interface T3Chat {
  id: string;
  check: boolean; // a watch's check chat
  parents: string[]; // the chat it was started by or forked from
  helper: boolean; // a delegated task's or a subagent's
  sideChat: boolean; // T3 archives it with its parent
  quietSince: number; // the newest change (an unarchive is one), run or message (epoch ms, 0: unknown)
  pinned: boolean;
  archived: boolean;
  hold: string; // why T3 still needs it ('' none)
}

const OVER_PR = new Set(['closed', 'merged']);

const json = (text: string | null): unknown => (text ? (JSON.parse(text) as unknown) : null);
const prKey = (pr: Record<string, unknown>): string =>
  `${String(pr['repository']).toLowerCase()}#${String(pr['number'])}`;

function linksOf(text: string | null): Record<string, unknown>[] {
  const parsed = json(text);
  return (Array.isArray(parsed) ? parsed : []).filter(isRecord);
}
function stateOf(link: Record<string, unknown>): string {
  const state = isRecord(link['snapshot']) ? link['snapshot']['state'] : '';
  return typeof state === 'string' ? state : '';
}

// The pull requests that are over by what T3 saw of them in any chat: merged once, or closed and nowhere open.
function overPrs(all: readonly (string | null)[]): Set<string> {
  const states = new Map<string, Set<string>>();
  for (const link of all.flatMap(linksOf)) {
    const state = stateOf(link);
    if (state) states.set(prKey(link), (states.get(prKey(link)) ?? new Set()).add(state));
  }
  return new Set(
    [...states].flatMap(([pr, s]) => (s.has('merged') || [...s].every((x) => OVER_PR.has(x)) ? [pr] : [])),
  );
}

// Whether a pull request of the chat is open or watched; one whose state T3 holds nowhere counts as open.
function prHold(over: ReadonlySet<string>, links: string | null, ...refs: (string | null)[]): boolean {
  const list = linksOf(links);
  const open = list.some(
    (link) => link['source'] !== 'stack-dismissed' && (Boolean(link['watch']) || !over.has(prKey(link))),
  );
  const known = new Set(list.map(prKey));
  return open || refs.map(json).some((ref) => isRecord(ref) && !known.has(prKey(ref)) && !over.has(prKey(ref)));
}

// The chats of `ids` with every chat above them and every chat under them (lineage and forks).
function familyOf(db: T3, ids: readonly string[]): Effect.Effect<string[], T3DbError> {
  return Effect.try({
    try: () => {
      const parent = parentOf(Thread.payload);
      const fork = field(Thread.payload, 'forkedFrom.threadId');
      const all = new Set(ids);
      for (let up = [...ids]; up.length;) {
        const rows = db.select({ parent, fork }).from(Thread).where(inArray(Thread.threadId, up)).all();
        up = rows.flatMap((r) => [r.parent, r.fork]).filter((id) => typeof id === 'string' && !all.has(id)) as string[];
        for (const id of up) all.add(id);
      }
      for (let down = [...ids]; down.length;) {
        const rows = db
          .select({ id: Thread.threadId })
          .from(Thread)
          .where(sql`${parent} in ${down} or ${fork} in ${down}`)
          .all();
        down = rows.map((r) => r.id).filter((id) => !all.has(id));
        for (const id of down) all.add(id);
      }
      return [...all];
    },
    catch: dbError,
  });
}

// Every chat T3 has not deleted; with `ids`, only those chats' families, their messages read too. `checks`: the root of
// the "Watch checks" project.
export function retentionChats(
  db: T3,
  checks: string,
  now: number,
  ids?: readonly string[],
): Effect.Effect<T3Chat[], T3DbError> {
  return Effect.gen(function* retentionChats() {
    const family = ids ? yield* familyOf(db, ids) : undefined;
    const outside = outsideChecks(checks);
    const rows = yield* query(() =>
      db
        .select({
          id: Thread.threadId,
          check: sql<number>`not ${outside}`,
          created: Thread.createdAt,
          updated: Thread.updatedAt,
          parent: parentOf(Thread.payload),
          fork: field(Thread.payload, 'forkedFrom.threadId'),
          relation: field(Thread.payload, 'lineage.relationshipToParent'),
          sideChat: field(Thread.payload, 'lineage.sideChat'),
          workflowStep: field(Thread.payload, 'lineage.workflowStep'),
          delegated: field(Thread.payload, 'delegatedFrom'),
          pinned: field(Thread.payload, 'pinnedAt'),
          archived: field(Thread.payload, 'archivedAt'),
          snoozed: field(Thread.payload, 'snoozedUntil'),
          links: field(Thread.payload, 'pullRequests'),
          linked: field(Thread.payload, 'linkedPullRequest'),
          branchPr: field(Thread.payload, 'branchPullRequest'),
        })
        .from(Thread)
        .where(and(isNull(Thread.deletedAt), family && inArray(Thread.threadId, family)))
        .all(),
    );
    const open = sql`${Run.completedAt} is null and coalesce(${Run.status}, '') not in ${SETTLED}`;
    const runs = new Map(
      (yield* query(() =>
        db
          .select({
            thread: Run.threadId,
            asked: max(Run.requestedAt),
            ended: max(Run.completedAt),
            open: sql<number>`count(*) filter (where ${open})`,
          })
          .from(Run)
          .where(family && inArray(Run.threadId, family))
          .groupBy(Run.threadId)
          .all(),
      )).map((r) => [r.thread, r]),
    );
    const said = new Map(
      family
        ? (yield* query(() =>
            db
              .select({ thread: Message.threadId, at: max(Message.createdAt) })
              .from(Message)
              .where(inArray(Message.threadId, family))
              .groupBy(Message.threadId)
              .all(),
          )).map((r) => [r.thread, r.at])
        : [],
    );
    const waiting = new Set(
      (yield* query(() =>
        db.select({ thread: Request.threadId }).from(Request).where(eq(Request.status, 'pending')).all(),
      )).map((r) => r.thread),
    );
    const scheduled = new Set(
      (yield* query(() =>
        db.select({ thread: ScheduledTask.threadId }).from(ScheduledTask).where(eq(ScheduledTask.enabled, 1)).all(),
      )).map((r) => r.thread),
    );
    // of every chat, deleted ones too: a helper's own record names its branch's pull request without its state
    const links = field(Thread.payload, 'pullRequests');
    const over = overPrs(
      (yield* query(() =>
        db
          .select({ links })
          .from(Thread)
          .where(sql`${links} is not null`)
          .all(),
      )).map((r) => r.links),
    );
    const chats = yield* query(() =>
      rows.map((r): T3Chat => {
        const run = runs.get(r.id);
        const hold =
          (run?.open ?? 0) > 0
            ? 'running'
            : waiting.has(r.id)
              ? 'waiting on you'
              : scheduled.has(r.id)
                ? 'scheduled task'
                : epochMs(r.snoozed) > now
                  ? 'snoozed'
                  : prHold(over, r.links, r.linked, r.branchPr)
                    ? PR_OPEN
                    : '';
        return {
          id: r.id,
          check: Boolean(Number(r.check)),
          parents: [r.parent, r.fork].filter((id) => typeof id === 'string'),
          helper: r.relation === 'subagent' || Boolean(Number(r.workflowStep)) || r.delegated !== null,
          sideChat: Boolean(Number(r.sideChat)),
          quietSince: Math.max(...[r.created, r.updated, run?.asked, run?.ended, said.get(r.id)].map(epochMs)),
          pinned: r.pinned !== null,
          archived: r.archived !== null,
          hold,
        };
      }),
    );
    // past PULL_MS every wait has run out, so only newer chats are asked
    for (const chat of chats) {
      if (chat.hold || now - chat.quietSince >= PULL_MS) continue;
      if (yield* waitingOn(db, chat.id, { now })) chat.hold = 'waiting for something';
    }
    return chats;
  });
}
