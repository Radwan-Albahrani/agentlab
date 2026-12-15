// What the rest of agentlab asks of this agent's T3 (contracts' `runtime`, and the reads of the companions' `bridge`):
// this app is the only process that opens it, so the hub, the gate, the host, agentctl, the updater and the companions
// ask here. Each answer is agentlab's shape, never one of T3's.
import { snapshotToWire, type ChatRecord, type Routing, type Snapshot } from '@agentlab/core/bridge';
import { activityToWire, worktreeUseToWire } from '@agentlab/core/runtime';
import type { Activity, Project, ThreadIssue, WatchAsk, Watched, WorktreeUse } from '@agentlab/core/runtime';
import type { NoticeAsk, NoticeSent, ProjectChat, T3Refused, T3Unreachable } from '@agentlab/t3';
import { asScalarString as str } from '@agentlab/platform/utils/json';
import { REVIEW_MARK } from '@agentlab/platform/review/brief';
import { Context, Effect, Layer } from 'effect';
import { AgentCtx } from '@/core/agent-ctx.ts';
import { ChatsRepository } from './repository.ts';
import { ChatsRuntimeHost } from './utils/hosts.ts';
import { pauseClosed } from './utils/pause.ts';

export const CHANGED_EVERY_MS = 500; // how often a held `wait` reads the chats it holds for

// What it answers keeps the wire's seconds (the controller turns the asks' waitS into ms), whatever the app holds in ms.
export interface RuntimeApi {
  activity: Effect.Effect<Activity, T3Unreachable>;
  watch(ask: WatchAsk): Effect.Effect<Watched, T3Unreachable>;
  busy: Effect.Effect<boolean, T3Unreachable>;
  inflight: Effect.Effect<[string, string][], T3Unreachable>;
  worktrees: Effect.Effect<{ known: boolean; trees: Record<string, WorktreeUse> }, T3Unreachable>;
  notice(ask: NoticeAsk): Effect.Effect<NoticeSent, T3Unreachable | T3Refused>;
  projects: Effect.Effect<Project[], T3Unreachable>;
  addProject(title: string, path: string): Effect.Effect<void, T3Unreachable | T3Refused>;
  startChat(s: ProjectChat): Effect.Effect<string, T3Unreachable | T3Refused>;
  restart: Effect.Effect<void, T3Refused>;
  health: Effect.Effect<boolean>;
  chats(
    chats: readonly [string, string][],
  ): Effect.Effect<{ snapshots: Record<string, Snapshot>; open: string[] }, T3Unreachable>;
  // whether the chats read differently within waitMs (looked at each CHANGED_EVERY_MS)
  changed(chats: readonly [string, string][], waitMs: number): Effect.Effect<boolean, T3Unreachable>;
  record(thread: string): Effect.Effect<ChatRecord, T3Unreachable>;
  // the Docket issue the chat's run works on, or null
  issue(thread: string): Effect.Effect<ThreadIssue | null>;
  // whether the chat is a PR review's, or was started by one (its brief carries the review mark)
  review(thread: string): Effect.Effect<boolean, T3Unreachable>;
  settled(thread: string, waitMs: number): Effect.Effect<boolean>;
  routing: Effect.Effect<Routing, T3Unreachable>;
  model: Effect.Effect<string>; // T3's default model, '' with none
}

export class ChatsRuntimeService extends Context.Service<ChatsRuntimeService, RuntimeApi>()(
  'agentlab/chats/ChatsRuntimeService',
  {
    make: Effect.gen(function* chatsRuntime() {
      const ctx = yield* AgentCtx;
      const { cancelled } = yield* ChatsRuntimeHost;
      const repo = yield* ChatsRepository;
      const t3 = () => ctx.t3.client(); // per call: a test that moves T3 is followed
      const service: RuntimeApi = {
        activity: Effect.map(
          Effect.suspend(() => t3().live),
          activityToWire,
        ),
        watch: (ask) => t3().watched(ask),
        busy: Effect.suspend(() => t3().busy),
        inflight: Effect.suspend(() => t3().inflight),
        worktrees: Effect.map(
          Effect.suspend(() => t3().worktrees),
          (trees) => ({
            known: trees !== undefined,
            trees: Object.fromEntries([...(trees ?? [])].map(([path, use]) => [path, worktreeUseToWire(use)])),
          }),
        ),
        notice: (ask) => t3().notice(ask),
        projects: Effect.suspend(() => t3().projects),
        addProject: (title, path) => t3().addProject(title, path),
        startChat: (s) => t3().startInProject(s),
        restart: Effect.suspend(() => t3().restartServer),
        health: Effect.suspend(() => t3().up),
        chats: (chats) =>
          Effect.map(t3().chats(chats), ({ snapshots, open }) => ({
            snapshots: Object.fromEntries(Object.entries(snapshots).map(([key, s]) => [key, snapshotToWire(s)])),
            open,
          })),
        changed: (chats, waitMs) =>
          Effect.gen(function* look() {
            const first = JSON.stringify(yield* t3().chats(chats));
            const until = Date.now() + waitMs;
            while (Date.now() < until) {
              yield* Effect.sleep(CHANGED_EVERY_MS);
              if (JSON.stringify(yield* t3().chats(chats)) !== first) return true;
            }
            return false;
          }),
        record: (thread) =>
          Effect.flatMap(t3().record(thread), ({ ended, ...rest }) =>
            Effect.map(
              Effect.promise(() => pauseClosed(ended, cancelled, thread)),
              (closed) => ({ ...rest, pause_closed: closed }),
            ),
          ),
        issue: (thread) => Effect.map(repo.issueOf(thread), (found) => found ?? null),
        review: (thread) => Effect.suspend(() => t3().marked(thread, REVIEW_MARK)),
        settled: (thread, waitMs) =>
          t3()
            .settled(thread, waitMs)
            .pipe(
              Effect.as(true),
              Effect.catch(() => Effect.succeed(false)),
            ),
        routing: Effect.suspend(() => t3().routing),
        model: Effect.sync(() => str(t3().selection.default()?.['model'])),
      };
      return service;
    }),
  },
) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(ChatsRepository.layer));
}
