// What the rest of agentlab asks of this agent's T3 (contracts' `runtime`, and the reads of the companions' `bridge`):
// this app is the only process that opens it, so the hub, the gate, the host, agentctl, the updater and the companions
// ask here. Each answer is agentlab's shape, never one of T3's.
import type { ChatRecord, Routing, Snapshot } from '@agentlab/core/bridge';
import type { Activity, Browser, Project, WatchAsk, Watched, WorktreeUse } from '@agentlab/core/runtime';
import type { ProjectChat, T3Refused, T3Unreachable } from '@agentlab/t3';
import * as auth from '@agentlab/t3/auth';
import { asScalarString as str } from '@agentlab/platform/utils/json';
import { Context, Effect, Layer } from 'effect';
import type { Ctx } from '../../ctx.ts';
import { t3Cli, t3Of } from '../../t3.ts';
import { pauseClosed } from './utils/pause.ts';

export type Cancelled = (thread: string) => Promise<string[]>; // the runs of a chat whose restart the owner cancelled

export interface RuntimeApi {
  activity: Effect.Effect<Activity, T3Unreachable>;
  watch(ask: WatchAsk): Effect.Effect<Watched, T3Unreachable>;
  busy: Effect.Effect<boolean, T3Unreachable>;
  inflight: Effect.Effect<[string, string][], T3Unreachable>;
  worktrees: Effect.Effect<{ known: boolean; trees: Record<string, WorktreeUse> }, T3Unreachable>;
  notice(text: string): Effect.Effect<string, T3Unreachable | T3Refused>;
  projects: Effect.Effect<Project[], T3Unreachable>;
  addProject(title: string, path: string): Effect.Effect<void, T3Unreachable | T3Refused>;
  startChat(s: ProjectChat): Effect.Effect<string, T3Unreachable | T3Refused>;
  browserSession(browser: Browser): Effect.Effect<string[]>; // [] when signed in already or T3 can't be asked
  restart: Effect.Effect<void, T3Refused>;
  health: Effect.Effect<boolean>;
  chats(
    chats: readonly [string, string][],
  ): Effect.Effect<{ snapshots: Record<string, Snapshot>; open: string[] }, T3Unreachable>;
  record(thread: string): Effect.Effect<ChatRecord, T3Unreachable>;
  settled(thread: string, waitS: number): Effect.Effect<boolean>;
  routing: Effect.Effect<Routing, T3Unreachable>;
  model: Effect.Effect<string>; // T3's default model, '' with none
}

const BROWSER_TTL = '5m';

export class Runtime extends Context.Service<Runtime, RuntimeApi>()('accounts/runtime/Runtime') {
  static layer(ctx: Ctx, cancelled: Cancelled): Layer.Layer<Runtime> {
    return Layer.sync(Runtime, () => {
      const t3 = () => t3Of(ctx); // per call: a test that moves T3 is followed
      const mint = () =>
        Effect.runPromise(
          Effect.map(
            auth.pair(t3Cli(ctx), { ttl: BROWSER_TTL, label: 'Browser', baseUrl: ctx.env.t3Url }),
            (made) => made.token,
          ),
        );
      return Runtime.of({
        activity: Effect.suspend(() => t3().live),
        watch: (ask) => t3().watched(ask),
        busy: Effect.suspend(() => t3().busy),
        inflight: Effect.suspend(() => t3().inflight),
        worktrees: Effect.map(
          Effect.suspend(() => t3().worktrees),
          (trees) => ({
            known: trees !== undefined,
            trees: Object.fromEntries(trees ?? []),
          }),
        ),
        notice: (text) => t3().notice(text),
        projects: Effect.suspend(() => t3().projects),
        addProject: (title, path) => t3().addProject(title, path),
        startChat: (s) => t3().startInProject(s),
        browserSession: (browser) =>
          auth.signIn(ctx.env.t3Url, browser, mint).pipe(Effect.catch(() => Effect.succeed<string[]>([]))),
        restart: Effect.suspend(() => t3().restartServer),
        health: Effect.suspend(() => t3().up),
        chats: (chats) => t3().chats(chats),
        record: (thread) =>
          Effect.flatMap(t3().record(thread), ({ ended, ...rest }) =>
            Effect.map(
              Effect.promise(() => pauseClosed(ended, cancelled, thread)),
              (closed) => ({ ...rest, pause_closed: closed }),
            ),
          ),
        settled: (thread, waitS) =>
          t3()
            .settled(thread, waitS)
            .pipe(
              Effect.as(true),
              Effect.catch(() => Effect.succeed(false)),
            ),
        routing: Effect.suspend(() => t3().routing),
        model: Effect.sync(() => str(t3().selection.default()?.['model'])),
      });
    });
  }
}
