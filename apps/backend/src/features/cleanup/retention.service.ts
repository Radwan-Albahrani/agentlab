// Old T3 chats deleted or archived by T3's own commands, in the agent's Accounts app (utils/retention.ts has the rule),
// only the kinds the owner switched on: one at a time with a gap, each judged again right before, stopping at T3's first failure or slow answer. Whose a chat
// is and whether its work is over come from runs.db, T3's database and the host's word on the companions.
import type { Input, Output } from '@agentlab/core';
import { PR_OPEN, type runtime } from '@agentlab/core/runtime';
import { WATCH_OVER } from '@agentlab/core/watch';
import { DAY_MS } from '@agentlab/platform/utils/time';
import type { T3Refused, T3Unreachable } from '@agentlab/t3';
import { sql, type SQL } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import { AgentCtx } from '@/core/agent-ctx.ts';
import { Database } from '@/core/database.ts';
import { readChatCleanup } from '@/features/agent-settings/index.ts';
import { anyChatsOn, inOrder, OFF, verdicts, type RetentionChat } from './utils/retention.ts';

export type RetentionAsk = Input<(typeof runtime)['retention']>;
export type RetentionDone = Output<(typeof runtime)['retention']>;

export interface Pacing {
  gapMs: number; // between two commands: T3 is single-threaded and people use it
  slowMs: number; // a command taking longer ends the run
  batchMs: number; // one call's work, inside the host's wait for its answer
}

export const PACING: Pacing = { gapMs: 250, slowMs: 10_000, batchMs: 30_000 };

export class CleanupRetentionService extends Context.Service<
  CleanupRetentionService,
  { readonly run: (ask: RetentionAsk, pacing?: Pacing) => Effect.Effect<RetentionDone, T3Unreachable | T3Refused> }
>()('agentlab/cleanup/CleanupRetentionService', {
  make: Effect.gen(function* cleanupRetention() {
    const ctx = yield* AgentCtx;
    const db = yield* Database;
    const threads = (query: SQL): string[] =>
      db.all<{ thread: string | null }>(query).flatMap((r) => (r.thread ? [r.thread] : []));

    // What runs.db says: the chats agentlab started, the companion of each it started for one, and why a chat's work
    // is not over.
    const records = () => {
      const started = db.all<{ thread: string; companion: string | null; purpose: string }>(
        sql`select thread_id as thread, companion_id as companion, purpose from chats`,
      );
      const over = sql.join(
        WATCH_OVER.map((s) => sql`${s}`),
        sql`, `,
      );
      const watched = sql`select id from watches where state not in (${over})`;
      const ours = new Set([
        ...started.map((r) => r.thread),
        ...threads(sql`select thread from watches union select setup as thread from watches`),
        ...threads(sql`select thread from watch_checks union select thread from watch_check_chats`),
        ...threads(sql`select thread from mentions union select thread from qa_kit_runs`),
      ]);
      const holds = new Map<string, string>();
      const hold = (why: string, query: SQL): void => {
        for (const thread of threads(query)) if (!holds.has(thread)) holds.set(thread, why);
      };
      hold(
        'Docket run not done',
        sql`select c.thread_id as thread from chats c join runs r on r.run_id = c.run_id
            where r.stage not in ('stopped', 'failed', 'merged')`,
      );
      hold('Docket run not done', sql`select thread from mentions where state not in ('answered', 'failed', 'stuck')`);
      hold(
        'watch not over',
        sql`select thread from watches where id in (${watched})
            union select setup as thread from watches where id in (${watched})
            union select thread from watch_checks where watch_id in (${watched})`,
      );
      hold(
        'waiting on a usage limit',
        // one still due weeks later was never closed, and holds nothing
        sql`select thread_id as thread from waits
            where state in ('waiting', 'resetting') and due_ms > ${ctx.now() - 7 * DAY_MS}`,
      );
      hold('running', sql`select thread from qa_kit_runs where state = 'making'`);
      const reviews = started.filter((r) => r.purpose === 'review').map((r) => r.thread);
      return { ours, holds, reviews, companions: new Map(started.map((r) => [r.thread, r.companion])) };
    };

    const judged = (ask: RetentionAsk, ids?: readonly string[]) =>
      Effect.map(ctx.t3.client().retention(ids), (found) => {
        const { ours, holds, reviews, companions } = records();
        const reviewed = new Set([...ask.reviews, ...reviews]);
        const open = new Set(ask.open);
        const unread = new Set(ask.unread);
        const chats = found.map((c): RetentionChat => ({
          id: c.id,
          parents: c.parents,
          origin: c.helper
            ? 'helper'
            : reviewed.has(c.id)
              ? 'review'
              : c.check || ours.has(c.id)
                ? 'agentlab'
                : 'person',
          sideChat: c.sideChat,
          quietSince: c.quietSince,
          pinned: c.pinned,
          archived: c.archived,
          hold:
            // a review said what it had to on its pull request, open or not
            (c.hold === PR_OPEN && reviewed.has(c.id) && !c.helper ? '' : c.hold) ||
            holds.get(c.id) ||
            (open.has(c.id) ? 'companion task open' : '') ||
            (unread.has(companions.get(c.id) ?? '') ? "its companion can't be read" : ''),
        }));
        // read each time: a switch turned off during a run stops it
        return { chats, found: verdicts(chats, ctx.now(), readChatCleanup(ctx.paths.settings)) };
      });

    return {
      run: (ask: RetentionAsk, pacing: Pacing = PACING) =>
        Effect.gen(function* retiring() {
          const began = Date.now();
          const done: RetentionDone = {
            helpers: 0,
            reviews: 0,
            started: 0,
            archived: 0,
            kept: {},
            more: false,
            stopped: '',
          };
          if (!anyChatsOn(readChatCleanup(ctx.paths.settings))) return done;
          const { chats, found } = yield* judged(ask);
          // a kind turned off is not reported: nothing was going to happen to it
          for (const v of found.values())
            if (v.act === 'keep' && v.why !== OFF) done.kept[v.why] = (done.kept[v.why] ?? 0) + 1;
          const count = (act: 'delete' | 'archive', chat: RetentionChat): void => {
            const kind = { helper: 'helpers', review: 'reviews', agentlab: 'started', person: 'archived' } as const;
            done[act === 'archive' ? 'archived' : kind[chat.origin]] += 1;
          };
          const todo = inOrder(chats, found);
          if (!ask.apply) {
            for (const { chat, act } of todo) count(act, chat);
            return done;
          }
          let acted = 0;
          for (const { chat, act } of todo) {
            if (acted >= ask.max || Date.now() - began >= pacing.batchMs) {
              done.more = true;
              break;
            }
            // it may have been picked up since the list was made
            if ((yield* judged(ask, [chat.id])).found.get(chat.id)?.act !== act) continue;
            const t3 = ctx.t3.client();
            const asked = Date.now();
            const failed = yield* (act === 'delete' ? t3.delete(chat.id) : t3.archive(chat.id)).pipe(
              Effect.as(''),
              Effect.catch((e) => Effect.succeed(e.why)),
            );
            if (failed) {
              done.stopped = failed;
              break;
            }
            count(act, chat);
            acted += 1;
            if (Date.now() - asked > pacing.slowMs) {
              done.stopped = 'T3 answers slowly';
              break;
            }
            yield* Effect.sleep(pacing.gapMs);
          }
          return done;
        }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
