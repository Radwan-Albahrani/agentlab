// The cleanup of Claude's and Codex's own files of old chats (utils/sessions.ts has the rules), in the host agent's home
// and in each agent's, where the owner switched it on. The agent's own T3 says who started the chat each session belongs
// to; while it can't, nothing goes. Claude Code's records beside the sessions aren't chats and go either way.
import { join } from 'node:path';
import type { CleanupItem } from '@agentlab/core/host';
import { runtime } from '@agentlab/core/runtime';
import { MAX_DEPTH, type SafeFolder } from '@agentlab/platform/files/safe';
import { DAY_MS } from '@agentlab/platform/utils/time';
import { plural } from '@agentlab/platform/utils/text';
import { Context, Effect, Layer } from 'effect';
import { askAccounts } from '@/core/accounts-client.ts';
import { HostContext, type Host } from '@/core/host-context.ts';
import { CleanupScanService, type CleanupScan } from './scan.service.ts';
import {
  CLAUDE_PROJECTS,
  CLAUDE_STATE,
  claudeSession,
  CODEX_SESSIONS,
  codexSession,
  daysOf,
  HELPER_DAYS,
  STATE_DAYS,
  STATE_FOLDERS,
  TRANSCRIPT_DAYS,
  TRANSCRIPT_FULL_DAYS,
  type ChatSessions,
} from './utils/sessions.ts';
import { switchesOf } from './utils/switches.ts';
import { CleanupWalkService, type Walk } from './walk.service.ts';

// One session's files and folder, and when any of them was last written to (epoch ms).
interface Session {
  paths: string[];
  last: number;
}

export interface OldSessions {
  helpers: Session[];
  others: Session[];
}

export interface CleanupSessions {
  // The sessions under the agent's folder `root` past their days, each with all its files.
  readonly old: (root: string, chats: ChatSessions, days?: number, now?: number) => Effect.Effect<OldSessions>;
  // What Claude Code left beside its sessions, untouched for STATE_DAYS.
  readonly state: (root: string, now?: number) => Effect.Effect<string[]>;
  readonly host: (dry: boolean) => Effect.Effect<CleanupItem[]>;
  readonly agent: (
    agent: string,
    cid: string,
    root: string,
    dry: boolean,
    full: boolean,
    known?: (path: string) => number | undefined,
  ) => Effect.Effect<CleanupItem[]>;
}

export class CleanupSessionsService extends Context.Service<CleanupSessionsService, CleanupSessions>()(
  'agentlab/cleanup/CleanupSessionsService',
) {
  static make(host: Host, scan: CleanupScan, walk: Walk = CleanupWalkService.make()): CleanupSessions {
    // When `name`, or anything in it, was last written to.
    const lastIn = (folder: SafeFolder, name: string, dir: boolean): number => {
      if (!dir) return folder.mtimeMs(name);
      using sub = walk.open(folder, name);
      return sub ? walk.newestIn(sub) : Infinity;
    };

    const claudeSessions = (root: string): Map<string, Session> => {
      const out = new Map<string, Session>();
      using projects = walk.open(root, CLAUDE_PROJECTS);
      for (const project of projects?.entries() ?? []) {
        if (!projects || !project.dir) continue;
        using folder = walk.open(projects, project.name);
        for (const e of folder?.entries() ?? []) {
          const id = claudeSession(e.name, e.dir);
          if (!folder || !id) continue;
          const key = `${project.name}/${id}`;
          const s = out.get(key) ?? { paths: [], last: 0 };
          s.paths.push(join(root, CLAUDE_PROJECTS, project.name, e.name));
          s.last = Math.max(s.last, lastIn(folder, e.name, e.dir));
          out.set(key, s);
        }
      }
      return out;
    };

    const codexSessions = (root: string): [string, Session][] => {
      const out: [string, Session][] = [];
      const visit = (folder: SafeFolder, path: string, depth: number): void => {
        for (const e of folder.entries()) {
          const at = join(path, e.name);
          if (!e.dir) out.push([codexSession(e.name), { paths: [at], last: folder.mtimeMs(e.name) }]);
          else if (depth > 0) {
            using sub = walk.open(folder, e.name);
            if (sub) visit(sub, at, depth - 1);
          }
        }
      };
      using top = walk.open(root, CODEX_SESSIONS);
      if (top) visit(top, join(root, CODEX_SESSIONS), MAX_DEPTH);
      return out;
    };

    const old: CleanupSessions['old'] = (root, chats, days = TRANSCRIPT_DAYS, now = Date.now()) =>
      Effect.sync(() => {
        const out: OldSessions = { helpers: [], others: [] };
        const all = [
          ...[...claudeSessions(root)].map(([key, s]) => [key.slice(key.indexOf('/') + 1), s] as const),
          ...codexSessions(root),
        ];
        for (const [id, s] of all) {
          const keep = daysOf(id, chats, days);
          if (keep === undefined || now - s.last < keep * DAY_MS) continue;
          (chats.helpers.has(id) ? out.helpers : out.others).push(s);
        }
        return out;
      });

    const state: CleanupSessions['state'] = (root, now = Date.now()) =>
      Effect.sync(() => {
        const out: string[] = [];
        for (const name of STATE_FOLDERS) {
          using folder = walk.open(root, `${CLAUDE_STATE}/${name}`);
          for (const e of folder?.entries() ?? []) {
            if (folder && now - lastIn(folder, e.name, e.dir) >= STATE_DAYS * DAY_MS)
              out.push(join(root, CLAUDE_STATE, name, e.name));
          }
        }
        return out;
      });

    // Who started the chat of each session, by the agent's T3 (the host agent's with no container); undefined while it
    // can't say.
    const chatsOf = (agent: string, cid: string | null): Effect.Effect<ChatSessions | undefined> =>
      Effect.tryPromise(() => askAccounts(host, agent, cid, runtime.sessions, {})).pipe(
        Effect.map((r) =>
          r.known && r.own && r.helpers ? { own: new Set(r.own), helpers: new Set(r.helpers) } : undefined,
        ),
        Effect.orElseSucceed(() => undefined),
      );

    const tidy = (
      root: string,
      agent: string,
      cid: string | null,
      dry: boolean,
      days: number,
      known?: (path: string) => number | undefined,
    ): Effect.Effect<CleanupItem[]> =>
      Effect.gen(function* tidying() {
        const out: CleanupItem[] = [];
        const add = (paths: readonly string[], name: string, why: string): Effect.Effect<void> =>
          Effect.map(scan.clear(root, paths, dry, known), ([, bytes]) => {
            if (paths.length) out.push({ kind: 'files', agent, name, outcome: 'cleaned', why, bytes });
          });
        const on = (yield* switchesOf(host, agent, cid)).files;
        const chats = on ? yield* chatsOf(agent, cid) : undefined;
        if (chats) {
          const found = yield* old(root, chats, days);
          for (const [sessions, whose, kept] of [
            [found.helpers, "helpers' chats and deleted ones", HELPER_DAYS],
            [found.others, 'chats no person started, or T3 no longer has', days],
          ] as const) {
            const name = `Claude's and Codex's files of ${plural(sessions.length, 'old chat')}`;
            const paths = sessions.flatMap((s) => s.paths);
            yield* add(paths, name, `${whose}, untouched ${Math.min(kept, days)} days`);
          }
        }
        const left = yield* state(root);
        yield* add(left, `${plural(left.length, 'record')} Claude Code kept of old sessions`, `${STATE_DAYS} days old`);
        return out;
      });

    return {
      old,
      state,
      host: (dry) =>
        Effect.suspend(() => {
          const ha = host.cluster().host_agent;
          return ha?.folder ? tidy(ha.folder, ha.id, null, dry, TRANSCRIPT_DAYS) : Effect.succeed([]);
        }),
      agent: (agent, cid, root, dry, full, known) =>
        tidy(root, agent, cid, dry, full ? TRANSCRIPT_FULL_DAYS : TRANSCRIPT_DAYS, known),
    };
  }

  static readonly layer: Layer.Layer<
    CleanupSessionsService,
    never,
    HostContext | CleanupScanService | CleanupWalkService
  > = Layer.effect(
    CleanupSessionsService,
    Effect.gen(function* make() {
      return CleanupSessionsService.of(
        CleanupSessionsService.make(yield* HostContext, yield* CleanupScanService, yield* CleanupWalkService),
      );
    }),
  );
}
