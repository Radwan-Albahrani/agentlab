// The cleanup of T3's leftover copies of Claude chats (utils/copies.ts has the rules), in the host agent's home and in
// each agent's, where the owner switched it on. The agent's own T3 says which sessions its chats use; the folders are read through open handles, never
// through a link. A session file can be hundreds of megabytes: it is read a piece at a time, letting other work go on.
import { closeSync, fstatSync, readSync } from 'node:fs';
import type { CleanupItem } from '@agentlab/core/host';
import { runtime } from '@agentlab/core/runtime';
import type { SafeFolder } from '@agentlab/platform/files/safe';
import { HOUR_MS } from '@agentlab/platform/utils/time';
import { plural } from '@agentlab/platform/utils/text';
import { Context, Effect, Layer } from 'effect';
import { askAccounts } from '@/core/accounts-client.ts';
import { HostContext, type Host } from '@/core/host-context.ts';
import { CleanupProcsService, type CleanupProcs } from './procs.service.ts';
import {
  addRow,
  COPY_HOURS,
  COPY_TITLE,
  LINE_MAX,
  markOf,
  noCopy,
  PROJECTS,
  rowOf,
  SESSION_FILE,
  TAIL_BYTES,
  titledCopy,
  type Copy,
} from './utils/copies.ts';
import type { Proc } from './utils/procs.ts';
import { switchesOf } from './utils/switches.ts';
import { CleanupWalkService, type Walk } from './walk.service.ts';

// Where to look: the agent's folder, who it is, and what says a session is in use (undefined when it can't say).
export interface CopyPlace {
  root: string;
  agent: string;
  sessions: Effect.Effect<ReadonlySet<string> | undefined>; // the sessions of its T3's chats
  running: Effect.Effect<readonly Proc[]>; // its processes; none means they couldn't be read
}

export interface CleanupCopies {
  // The place's leftover copies removed, each with its session folder. `dry` only counts them, comparing nothing.
  readonly sweep: (place: CopyPlace, dry: boolean, now?: number) => Effect.Effect<CleanupItem[]>;
  readonly host: (dry: boolean) => Effect.Effect<CleanupItem[]>;
  readonly agent: (agent: string, cid: string, root: string, dry: boolean) => Effect.Effect<CleanupItem[]>;
}

interface Found {
  project: string;
  session: string;
  mtimeMs: number;
  size: number;
}

interface Gone {
  n: number;
  bytes: number;
}

const CHUNK = 4_194_304;

export class CleanupCopiesService extends Context.Service<CleanupCopiesService, CleanupCopies>()(
  'agentlab/cleanup/CleanupCopiesService',
) {
  static make(host: Host, procs: CleanupProcs, walk: Walk = CleanupWalkService.make()): CleanupCopies {
    // A folder kept open while `use` runs, reached without following a link; `none` when it isn't there.
    const within = <A>(
      base: string | SafeFolder,
      rel: string,
      none: A,
      use: (folder: SafeFolder) => Effect.Effect<A>,
    ): Effect.Effect<A> =>
      Effect.acquireUseRelease(
        Effect.sync(() => walk.open(base, rel)),
        (folder) => (folder ? use(folder) : Effect.succeed(none)),
        (folder) => Effect.sync(() => folder?.close()),
      );

    // Every line of an open file handed to `each` until it says false; whether it was read to the end.
    const readLines = (fd: number, each: (line: string) => boolean): Effect.Effect<boolean> =>
      Effect.gen(function* reading() {
        const chunk = Buffer.allocUnsafe(CHUNK);
        let rest: Buffer[] = []; // the pieces of a line whose end is not read yet
        let held = 0;
        for (;;) {
          const n = readSync(fd, chunk, 0, CHUNK, null);
          if (!n) return !held || each(Buffer.concat(rest).toString());
          let from = 0;
          for (let to = chunk.indexOf(10); to >= 0 && to < n; to = chunk.indexOf(10, from)) {
            const end = chunk.subarray(from, to);
            const line = held ? Buffer.concat([...rest, end]).toString() : end.toString();
            rest = [];
            held = 0;
            from = to + 1;
            if (line && !each(line)) return false;
          }
          if (from < n) rest.push(Buffer.from(chunk.subarray(from, n)));
          held += n - from;
          if (held > LINE_MAX) return false;
          yield* Effect.sleep(0);
        }
      });

    const eachLine = (folder: SafeFolder, name: string, each: (line: string) => boolean): Effect.Effect<boolean> =>
      Effect.acquireUseRelease(
        Effect.sync(() => folder.openFile(name)),
        (fd) => (fd === undefined ? Effect.succeed(false) : readLines(fd, each)),
        (fd) =>
          Effect.sync(() => {
            if (fd !== undefined) closeSync(fd);
          }),
      );

    const tailOf = (folder: SafeFolder, name: string): string => {
      const fd = folder.openFile(name);
      if (fd === undefined) return '';
      try {
        const buf = Buffer.allocUnsafe(TAIL_BYTES);
        const n = readSync(fd, buf, 0, TAIL_BYTES, Math.max(0, fstatSync(fd).size - TAIL_BYTES));
        return buf.toString('utf8', 0, n);
      } finally {
        closeSync(fd);
      }
    };

    // The quiet session files named as copies that no chat of its T3 uses.
    const find = (projects: SafeFolder, used: ReadonlySet<string>, now: number): Effect.Effect<Found[]> =>
      Effect.gen(function* finding() {
        const out: Found[] = [];
        for (const p of projects.entries()) {
          if (!p.dir) continue;
          yield* Effect.sleep(0);
          using folder = walk.open(projects, p.name);
          if (!folder) continue;
          for (const name of folder.names('.jsonl')) {
            const session = SESSION_FILE.exec(name)?.[1];
            const st = folder.lstat(name);
            if (!session || !st?.isFile() || used.has(session) || now - st.mtimeMs < COPY_HOURS * HOUR_MS) continue;
            if (titledCopy(tailOf(folder, name), session)) {
              out.push({ project: p.name, session, mtimeMs: st.mtimeMs, size: st.size });
            }
          }
        }
        return out;
      });

    // Those of one project's copies whose original holds everything in them.
    const proven = (folder: SafeFolder, found: readonly Found[]): Effect.Effect<Found[]> =>
      Effect.gen(function* proving() {
        const bySource = new Map<string, [Found, Copy][]>();
        for (const f of found) {
          const copy = noCopy();
          const whole = yield* eachLine(folder, `${f.session}.jsonl`, (line) => {
            const row = rowOf(line);
            return row !== undefined && addRow(copy, row);
          });
          if (!whole || copy.title !== COPY_TITLE || !SESSION_FILE.test(`${copy.source}.jsonl`)) continue;
          if (found.some((other) => other.session === copy.source)) continue; // its original may go itself
          bySource.set(copy.source, [...(bySource.get(copy.source) ?? []), [f, copy]]);
        }
        const out: Found[] = [];
        for (const [source, copies] of bySource) {
          yield* eachLine(folder, `${source}.jsonl`, (line) => {
            const row = rowOf(line); // undefined for a line being written right now
            const uuid = row?.['uuid'];
            if (!row || typeof uuid !== 'string') return true;
            const mark = markOf(uuid, row);
            for (const [, copy] of copies) copy.marks.delete(mark);
            return true;
          });
          out.push(...copies.filter(([, copy]) => !copy.marks.size).map(([f]) => f));
        }
        return out;
      });

    // A copy's session folder holds nothing but Claude Code's record of its model calls (or there is none).
    const onlyRecords = (folder: SafeFolder, session: string): boolean => {
      const st = folder.lstat(session);
      if (!st) return true;
      using own = walk.open(folder, session);
      if (!own) return false;
      return own.entries().every((e) => {
        if (e.name !== 'subagents') return false;
        using sub = walk.open(own, e.name);
        return sub?.entries().every((x) => x.name === 'model-calls') ?? false;
      });
    };

    // One project's copies removed: how many, and the space they gave back.
    const remove = (place: CopyPlace, folder: SafeFolder, copies: readonly Found[]): Effect.Effect<Gone> =>
      Effect.gen(function* removing() {
        const gone: Gone = { n: 0, bytes: 0 };
        const going = yield* proven(folder, copies);
        if (!going.length) return gone;
        // asked again: comparing takes a while, and T3 may have moved a chat to its copy meanwhile
        const running = yield* place.running;
        const used = yield* place.sessions;
        if (!used || !running.length) return gone;
        for (const f of going) {
          const file = `${f.session}.jsonl`;
          const st = folder.lstat(file);
          if (used.has(f.session) || st?.mtimeMs !== f.mtimeMs || st.size !== f.size) continue;
          if (running.some((p) => p.argv.some((arg) => arg.includes(f.session)))) continue;
          if (!onlyRecords(folder, f.session)) continue;
          gone.bytes += folder.removeTree(file) + folder.removeTree(f.session);
          gone.n++;
        }
        return gone;
      });

    const sweep: CleanupCopies['sweep'] = (place, dry, now = Date.now()) =>
      within<CleanupItem[]>(place.root, PROJECTS, [], (projects) =>
        Effect.gen(function* sweeping() {
          const item = (n: number, outcome: CleanupItem['outcome'], why: string, bytes = 0): CleanupItem => ({
            kind: 'files',
            agent: place.agent,
            name: `${plural(n, 'copy', 'copies')} of chats made to compact them`,
            outcome,
            why,
            bytes,
          });
          const used = yield* place.sessions;
          if (!used) return [];
          const found = yield* find(projects, used, now);
          if (!found.length) return [];
          if (dry) return [item(found.length, 'skipped', 'compared with their originals by the real run')];
          const done: Gone = { n: 0, bytes: 0 };
          for (const [project, copies] of Map.groupBy(found, (f) => f.project)) {
            const gone = yield* within(projects, project, { n: 0, bytes: 0 }, (folder) =>
              remove(place, folder, copies),
            );
            done.n += gone.n;
            done.bytes += gone.bytes;
          }
          const left = found.length - done.n;
          return [
            ...(done.n ? [item(done.n, 'cleaned', 'the original chats hold everything in them', done.bytes)] : []),
            ...(left ? [item(left, 'skipped', 'in use, or not everything in them is in the original chat')] : []),
          ];
        }),
      );

    // The sessions of the chats in an agent's T3 (the host agent's with no container).
    const sessionsOf = (agent: string, cid: string | null): Effect.Effect<ReadonlySet<string> | undefined> =>
      Effect.tryPromise(() => askAccounts(host, agent, cid, runtime.sessions, {})).pipe(
        Effect.map((r) => (r.known ? new Set(r.sessions) : undefined)),
        Effect.orElseSucceed(() => undefined),
      );

    // The place swept when its owner switched copies on.
    const switched = (place: CopyPlace, cid: string | null, dry: boolean): Effect.Effect<CleanupItem[]> =>
      Effect.flatMap(switchesOf(host, place.agent, cid), (on) => (on.copies ? sweep(place, dry) : Effect.succeed([])));

    return {
      sweep,
      host: (dry) =>
        Effect.suspend(() => {
          const ha = host.cluster().host_agent;
          if (!ha?.folder) return Effect.succeed([]);
          const place = {
            root: ha.folder,
            agent: ha.id,
            sessions: sessionsOf(ha.id, null),
            running: procs.readProcs(1),
          };
          return switched(place, null, dry);
        }),
      agent: (agent, cid, root, dry) =>
        switched({ root, agent, sessions: sessionsOf(agent, cid), running: procs.inContainer(cid) }, cid, dry),
    };
  }

  static readonly layer: Layer.Layer<
    CleanupCopiesService,
    never,
    HostContext | CleanupProcsService | CleanupWalkService
  > = Layer.effect(
    CleanupCopiesService,
    Effect.gen(function* make() {
      return CleanupCopiesService.of(
        CleanupCopiesService.make(yield* HostContext, yield* CleanupProcsService, yield* CleanupWalkService),
      );
    }),
  );
}
