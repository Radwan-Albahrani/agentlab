// What the owner and their companions do with the watches: the list the hub shows, what waits on the owner, a watch started,
// a button pressed, and the notices a companion posts. A refusal the engine makes (a bad PR, a second
// press) comes out as the Error it threw, with its HTTP status (the controller answers it).
import {
  WatchRef,
  type ActInput,
  type GroupView,
  type Notice,
  type WatchChat,
  type WatchView,
} from '@agentlab/core/watch';
import { Context, Effect, Layer } from 'effect';
import { MINUTE_MS } from '@agentlab/platform/utils/time';
import { WatchStepFailed } from './errors.ts';
import { WatchesRepository } from './repository.ts';
import {
  act,
  asksOf,
  chatOf,
  connectorList,
  fixResumed,
  hubOf,
  start,
  startMany,
  type StartIn,
  type StartManyIn,
} from './utils/engine.ts';
import { WatchesHostService } from './host.service.ts';
import { chatText } from './utils/prompts.ts';
import { notItsOwn } from './utils/store.ts';
import { groupOf, shownView } from './utils/view.ts';
import { watchOver } from './watch.machine.ts';

const CARRIER_GONE_MS = 5 * MINUTE_MS; // companions look every 20 s

export type Started = Awaited<ReturnType<typeof start>>;
export type StartedMany = Awaited<ReturnType<typeof startMany>>;

const failed = (error: unknown): Error =>
  error instanceof Error ? error : new WatchStepFailed({ message: String(error) });

export class WatchesService extends Context.Service<
  WatchesService,
  {
    // every watch the hub shows (one whose view fails is left out), every watch ever by its pull request, the
    // connectors a plan may read, the one check the running watches share, and each repository's own window in hours
    readonly list: Effect.Effect<{
      watches: WatchView[];
      refs: WatchRef[];
      connectors: string[];
      group: GroupView;
      repoHours: Record<string, number>;
    }>;
    // how many asks wait on the owner
    readonly needs: Effect.Effect<{ asks: number }>;
    readonly start: (input: StartIn) => Effect.Effect<Started, Error>;
    // several PRs started together: one plan, one Allow
    readonly startMany: (input: StartManyIn) => Effect.Effect<StartedMany, Error>;
    readonly act: (input: ActInput) => Effect.Effect<string, Error>;
    // Docket started a fix's run again (its card's Resume): its watch goes on with it
    readonly fixResumed: (runId: string) => Effect.Effect<void>;
    // the watch's row; its companion is the one it was asked from, or the one carrying the notices of a watch from T3 or the hub
    readonly companionOf: (id: string) => Effect.Effect<{ companion: string; over: boolean } | undefined>;
    // whether T3 chat `thread` is the own chat of a watch the companion `caller` was asked for or carries the notices of
    readonly chatIsOf: (thread: string, caller: string) => Effect.Effect<boolean>;
    // the chat a reply about watch `id` (its problem `hit`, '' for the watch as a whole) goes on in, for `caller`: the
    // watch's own and its record, '' when it has none or doesn't have the context, undefined when the watch is not the companion's
    readonly chatFor: (id: string, hit: string, caller: string) => Effect.Effect<WatchChat | undefined>;
    // the notices waiting for the companion `caller`: its own and, for one companion at a time, those of watches asked from
    // T3 or the hub
    readonly noticesFor: (caller: string) => Effect.Effect<Notice[]>;
    // the companion posted a notice; false (nothing marked) when it is another companion's
    readonly taken: (id: string, caller: string) => Effect.Effect<boolean>;
    // every notice not posted yet, and marking these posted: the hub's, when the agent has no companion
    readonly unsent: Effect.Effect<(Notice & { created: number })[]>;
    readonly sent: (ids: readonly string[]) => Effect.Effect<void>;
  }
>()('agentlab/watches/WatchesService', {
  make: Effect.gen(function* make() {
    const d = yield* WatchesHostService;
    const repo = yield* WatchesRepository;
    // the companion that carries what none was asked for: the first to look, until it stops looking
    let carrier = { id: '', at: 0 };
    const carries = (caller: string): boolean => {
      const now = d.ctx.now();
      if (carrier.id !== caller && now - carrier.at < CARRIER_GONE_MS) return false;
      carrier = { id: caller, at: now };
      return true;
    };
    // whether the watch speaks through `caller`: asked from it, or from T3 or the hub while no other companion carries those
    const speaksThrough = (w: { called: { companion: string } | null }, caller: string): boolean =>
      w.called ? w.called.companion === caller : carries(caller);
    // the notices not posted yet that `mine` keeps, as their carrier posts them
    const waiting = (mine: (n: { called: { companion: string } | null }) => boolean) =>
      Effect.gen(function* waiting() {
        const out: (Notice & { created: number })[] = [];
        for (const n of yield* repo.waiting()) {
          if (!mine(n)) continue;
          const w = yield* repo.get(n.watchId);
          if (!w) continue;
          const pr = { title: chatText(w.title, 100), url: w.url, repo: w.repo, number: w.number };
          const { id, kind, tone, text, owner, about, hit, called, buttons, author, created } = n;
          const hub = hubOf(d.ctx, n.watchId);
          const to = { pr, hub, called, buttons, author, created };
          out.push({ id, watch: n.watchId, kind, tone, text, owner, about, hit, ...to });
        }
        return out;
      });
    return {
      list: Effect.gen(function* list() {
        const rows = yield* repo.all();
        const views = yield* Effect.promise(() => Promise.all(rows.map((w) => shownView(d, w))));
        const group = yield* Effect.promise(() => groupOf(d));
        return {
          watches: views.filter((v) => v !== null),
          // one row that breaks the contract never takes the list with it
          refs: (yield* repo.refs()).filter((r) => WatchRef.safeParse(r).success),
          connectors: connectorList(d.ctx).map((c) => c.name),
          group,
          repoHours: yield* repo.repoHours(),
        };
      }),
      needs: Effect.sync(() => ({ asks: asksOf(d) })),
      start: (input) => Effect.tryPromise({ try: () => start(d, input), catch: failed }),
      startMany: (input) => Effect.tryPromise({ try: () => startMany(d, input), catch: failed }),
      act: (input) => Effect.tryPromise({ try: () => act(d, input), catch: failed }),
      fixResumed: (runId) => Effect.promise(() => fixResumed(d, runId)),
      companionOf: (id) =>
        Effect.map(
          repo.get(id),
          (w) => w && { companion: w.called?.companion ?? carrier.id, over: watchOver(w.state) },
        ),
      chatIsOf: (thread, caller) => Effect.map(repo.ofChat(thread), (w) => w !== undefined && speaksThrough(w, caller)),
      chatFor: (id, hit, caller) =>
        Effect.gen(function* chatFor() {
          const w = yield* repo.get(id);
          if (!w || !speaksThrough(w, caller)) return undefined;
          const chat = chatOf(d, w);
          return hit && notItsOwn(d, hit) ? { ...chat, thread: '' } : chat;
        }),
      noticesFor: (caller) =>
        Effect.suspend(() => {
          const mine = carries(caller);
          return waiting((n) => (n.called === null ? mine : n.called.companion === caller));
        }),
      unsent: waiting(() => true),
      sent: (ids) => Effect.forEach(ids, (id) => repo.taken(id, d.ctx.now()), { discard: true }),
      taken: (id, caller) =>
        Effect.gen(function* taken() {
          const n = (yield* repo.waiting()).find((x) => x.id === id);
          if (n && n.called !== null && n.called.companion !== caller) return false;
          yield* repo.taken(id, d.ctx.now());
          return true;
        }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(WatchesRepository.layer));
}
