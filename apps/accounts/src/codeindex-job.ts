// Keeps the code index (codeindex.ts) current: one job per T3 project repository on the agent's `code-index` queue, one
// at a time, at the lowest priority (nice 19 and ionice idle; in an agent also the host broker's memory admission).
// A repository is indexed the first time it is seen, again after a chat turn ends in its project with the repository
// changed (at most every 10 minutes), and nightly. No watcher and no git hook: a resident process per agent costs RAM.
// Every repository is indexed, big ones too: a build over its memory ceiling (memoryCeilingMb) is killed on its own,
// never the agent, and that repository waits for the nightly run or a higher ceiling.
// The index never reaches a repository: codebase-memory-mcp keeps it in the agent's home (codeindex.cacheDir), and a
// run that leaves anything of its own in `git status` fails.
// A job never fails: what went wrong in a repository is kept with it (the Sign-ins page's rows, and one count in the
// agent's summary for the hub's Needs you), and a missing or broken program pauses every build until the setup changes.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';
import type { CodeIndexHealth } from '@agentlab/contracts/accounts';
import type { Queue } from 'bullmq';
import { add, obliterateAll } from '@agentlab/queue';
import { Project, readT3, Run, Thread, epoch } from '@agentlab/t3db';
import { eq, isNull, max } from 'drizzle-orm';
import { z } from 'zod';
import {
  cacheDir,
  configure,
  followInstalled,
  on,
  problem,
  PROGRAM,
  projectName,
  serverEnv,
  version,
} from './codeindex.ts';
import type { Ctx } from './ctx.ts';
import { readJsonLoose, writeText } from './files.ts';
import { codeIndex, codeIndexNightly } from './queue.ts';

export const DEBOUNCE_S = 600; // a repository is updated at most this often after chat turns
export const NIGHTLY = '30 3 * * *';
export const LOOP_MS = 60_000;
// a wedged index is stopped so it can't hold the queue (an 8,850-file monorepo takes under a minute on 2 CPUs)
export const RUN_LIMIT_MS = 45 * 60_000;
// a full build peaked at 240 MB on agentlab (1,160 files), 713 MB on an 8,850-file monorepo and 2.4 GB on vscode
// (22,336): room for those and bigger, on an agent whose limit allows it
export const MEMORY_CEILING_MB = 6144;
export const MEMORY_SHARE = 0.4; // of the agent's own memory limit, when that is lower
export const WATCH_MS = 2000;
export const OUT_OF_MEMORY = 'Ran out of memory while indexing; tries again tonight';
export const EXIT_MISSING = 127; // a program that could not be started
export const MARK = 'AGENTLAB_CODE_INDEX_RUN'; // in the environment of every process one build starts
// What it could write into a repository: its graph file (only with persistence, which we never ask for) and the agent
// files its installer writes (which we never run).
const ITS_FILES = ['.codebase-memory/', 'CLAUDE.md', '.claude/', 'AGENTS.md', '.mcp.json', '.codex/'];

const Entry = z.object({
  fingerprint: z.string(),
  at: z.number(),
  ok: z.boolean(),
  // the memory ceiling (MB) its last build was killed at: tried again nightly, or once the ceiling is higher (`true`
  // was written before the ceiling was kept, which was 2560 MB then)
  oom: z.union([z.number(), z.literal(true).transform(() => 2560)]).optional(),
  error: z.string().optional(), // why its last build failed: tried again once the repository changes
  version: z.string().optional(), // the program's version that failed: a new one tries every failed repository again
});
type Entry = z.infer<typeof Entry>;
const Indexed = z.record(z.string(), Entry);
type Indexed = z.infer<typeof Indexed>;

export function indexed(ctx: Ctx): Indexed {
  const parsed = Indexed.safeParse(readJsonLoose(ctx.paths.codeIndex) ?? {});
  return parsed.success ? parsed.data : {};
}

function remember(ctx: Ctx, repo: string, entry: Omit<Entry, 'at'>): void {
  writeText(ctx.paths.codeIndex, JSON.stringify({ ...indexed(ctx), [repo]: { ...entry, at: ctx.now() } }));
}

// A pause a build hit (a program it runs could not start), held for the setup it was hit with.
const Pause = z.object({ why: z.string(), setup: z.string() });

// What a pause holds for: the program's version and the memory ceiling; a new binary or a higher ceiling lifts it.
async function setup(ctx: Ctx): Promise<string> {
  return `${(await version(ctx)) ?? ''}@${memoryCeilingMb()}`;
}

// Why no build runs at all (the program or one it runs with is missing or does not start), or ''.
export async function paused(ctx: Ctx): Promise<string> {
  const why = await problem(ctx);
  if (why) return why;
  const missing = ['nice', 'ionice'].find((p) => !Bun.which(p));
  if (missing) return `${missing} is not installed`;
  const held = Pause.safeParse(readJsonLoose(ctx.paths.codeIndexPause));
  if (!held.success) return '';
  if (held.data.setup === (await setup(ctx))) return held.data.why;
  rmSync(ctx.paths.codeIndexPause, { force: true });
  return '';
}

async function pause(ctx: Ctx, why: string): Promise<void> {
  writeText(ctx.paths.codeIndexPause, JSON.stringify({ why, setup: await setup(ctx) }));
}

// The most a build may use: MEMORY_CEILING_MB, or MEMORY_SHARE of the agent's own limit when that is lower.
export function memoryCeilingMb(cgroup = '/sys/fs/cgroup'): number {
  try {
    const limit = readFileSync(join(cgroup, 'memory.max'), 'utf8').trim();
    if (/^\d+$/.test(limit)) return Math.min(MEMORY_CEILING_MB, Math.floor((Number(limit) / 2 ** 20) * MEMORY_SHARE));
  } catch {
    // no limit to read
  }
  return MEMORY_CEILING_MB;
}

// The processes of one build: those with `MARK=<run>` in their environment. Its index runs in a daemon and a worker
// that leave the build's process group and session, so the group alone would miss them.
export function runPids(run: string, proc = '/proc'): number[] {
  const mark = `${MARK}=${run}`;
  return readdirSync(proc)
    .filter((d) => /^\d+$/.test(d))
    .flatMap((pid) => {
      try {
        return readFileSync(join(proc, pid, 'environ'), 'utf8')
          .split('\0')
          .includes(mark)
          ? [Number(pid)]
          : [];
      } catch {
        return []; // ended meanwhile, or not ours to read
      }
    });
}

// The memory those processes hold, in MB: their proportional share (so shared pages count once) of anonymous and shared
// memory, which can't be dropped the way mapped files can; the measured peaks above are the same kind.
export function runMemoryMb(pids: readonly number[], proc = '/proc'): number {
  let kb = 0;
  for (const pid of pids) {
    try {
      const rollup = readFileSync(join(proc, String(pid), 'smaps_rollup'), 'utf8');
      for (const kind of ['Anon', 'Shmem'])
        kb += Number(new RegExp(`^Pss_${kind}:\\s+(\\d+)`, 'm').exec(rollup)?.[1] ?? 0);
    } catch {
      // ended meanwhile
    }
  }
  return kb / 1024;
}

export function hasIndex(ctx: Ctx, repo: string): boolean {
  return existsSync(join(cacheDir(ctx), `${projectName(repo)}.db`));
}

export interface Project {
  repo: string;
  turnEnded: number; // epoch seconds the newest chat turn in it ended; 0 for none
}

// The agent's T3 projects, by their folder, with when a chat turn last ended in each.
export function projects(ctx: Ctx): Project[] {
  if (!existsSync(ctx.paths.t3Db)) return [];
  const rows = readT3(ctx.paths.t3Db, (db) =>
    db
      .select({ root: Project.workspaceRoot, ended: max(Run.completedAt) })
      .from(Project)
      .leftJoin(Thread, eq(Thread.projectId, Project.projectId))
      .leftJoin(Run, eq(Run.threadId, Thread.threadId))
      .where(isNull(Project.deletedAt))
      .groupBy(Project.projectId)
      .all(),
  );
  return rows.flatMap((r) =>
    r.root && isAbsolute(r.root) ? [{ repo: resolve(r.root), turnEnded: r.ended ? epoch(r.ended) : 0 }] : [],
  );
}

async function git(ctx: Ctx, repo: string, ...args: string[]): Promise<string | null> {
  const r = await ctx.sh.exec(['git', '--no-optional-locks', '-C', repo, ...args], { timeoutMs: 60_000 });
  return r.code === 0 ? r.stdout : null;
}

// The repository's main checkout state (its HEAD and what is changed in it), or null when `repo` is no repository's
// top folder or is a worktree (a chat in a worktree asks its main checkout's index).
export async function fingerprint(ctx: Ctx, repo: string): Promise<string | null> {
  const where = await git(ctx, repo, 'rev-parse', '--show-toplevel', '--git-dir', '--git-common-dir');
  const [top, gitDir, common] = (where ?? '').trim().split('\n');
  if (!top || resolve(top) !== repo || resolve(repo, gitDir ?? '') !== resolve(repo, common ?? '')) return null;
  const head = (await git(ctx, repo, 'rev-parse', '--verify', '--quiet', 'HEAD')) ?? '';
  const changed = await git(ctx, repo, 'status', '--porcelain=v1', '-z');
  if (changed === null) return null;
  return createHash('sha256').update(head).update('\0').update(changed).digest('hex').slice(0, 16);
}

// `git status` paths (untracked ones in full, ignored ones left out).
async function statusPaths(ctx: Ctx, repo: string): Promise<Set<string>> {
  const out = (await git(ctx, repo, 'status', '--porcelain=v1', '-z', '--untracked-files=all')) ?? '';
  return new Set(out.split('\0').flatMap((e) => (e.length > 3 ? [e.slice(3)] : [])));
}

function itsFile(path: string): boolean {
  return ITS_FILES.some((f) => (f.endsWith('/') ? path.startsWith(f) : path === f || path.startsWith(`${f}/`)));
}

// What the run left in `git status` that the code index writes: never allowed.
export function leaked(before: ReadonlySet<string>, after: ReadonlySet<string>): string[] {
  return [...after].filter((p) => !before.has(p) && itsFile(p)).toSorted();
}

export interface Ran {
  code: number;
  out: string; // the tail of what it printed on stderr
  oom?: boolean; // killed at its memory ceiling
}

// Runs the indexer with `argv`; ends it when `cancelled` aborts.
export type Runner = (argv: string[], cancelled: AbortSignal) => Promise<Ran>;

export interface Limits {
  limitMs: number; // stopped after this long
  memoryMb: number; // killed once its processes use more
  watchMs?: number; // how often its memory is read
}

// A runner of `command` (codebase-memory-mcp, or a stand-in in tests) that is stopped at its limits. Each run gets a
// daemon of its own (CBM_RUNTIME_DIR): a chat's daemon would build it outside our priority and memory watch.
export const spawnRunner =
  (command: readonly string[], limits: () => Limits, env: Record<string, string> = {}): Runner =>
  async (argv, cancelled) => {
    const { limitMs, memoryMb, watchMs = WATCH_MS } = limits();
    const run = randomUUID();
    const runtime = mkdtempSync(join(tmpdir(), 'code-index-'));
    let proc;
    try {
      proc = Bun.spawn([...command, ...argv], {
        env: { ...process.env, ...env, CBM_RUNTIME_DIR: runtime, [MARK]: run },
        stdin: 'ignore',
        stdout: 'ignore',
        stderr: 'pipe',
        detached: true, // its own process group: a cancel, the time limit or our exit ends all of it
      });
    } catch (error) {
      rmSync(runtime, { recursive: true, force: true });
      return { code: EXIT_MISSING, out: error instanceof Error ? error.message : String(error) };
    }
    const stop = (): void => {
      for (const pid of [-proc.pid, ...runPids(run)]) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // already gone
        }
      }
    };
    cancelled.addEventListener('abort', stop, { once: true });
    process.once('exit', stop);
    const late = { timedOut: false, oom: false };
    const timer = setTimeout(() => {
      late.timedOut = true;
      stop();
    }, limitMs);
    // the container's cgroup is read-only and its own budget setting is no ceiling, so the memory is watched from here
    const watch = setInterval(() => {
      if (runMemoryMb(runPids(run)) <= memoryMb) return;
      late.oom = true;
      stop();
    }, watchMs);
    const stderr = await new Response(proc.stderr).text();
    const code = await proc.exited;
    clearTimeout(timer);
    clearInterval(watch);
    if (late.oom || late.timedOut || cancelled.aborted) stop(); // its daemon and worker too
    cancelled.removeEventListener('abort', stop);
    process.removeListener('exit', stop);
    rmSync(runtime, { recursive: true, force: true });
    const tail = stderr.trim().split('\n').slice(-20).join('\n');
    const why = late.oom
      ? `killed over its ${memoryMb} MB memory ceiling`
      : late.timedOut
        ? `stopped after ${Math.round(limitMs / 1000)} s, still running`
        : '';
    return { code, out: `${why}\n${tail}`.trim(), oom: late.oom };
  };

// The indexer at the lowest priority: nice 19 and idle I/O, in an agent through agent-throttle-run (the host broker's
// memory admission); the host agent runs beside the broker, not under it, so nice alone
export function lowest(program: string, throttle: string | null = Bun.which('agent-throttle-run')): string[] {
  const nice = throttle ? [throttle, PROGRAM] : ['nice', '-n', '19'];
  return [...nice, 'ionice', '-c3', program];
}

export const realRunner = (ctx: Ctx): Runner =>
  spawnRunner(
    lowest(ctx.env.codebaseMemory),
    () => ({ limitMs: RUN_LIMIT_MS, memoryMb: memoryCeilingMb() }),
    serverEnv(ctx),
  );

// One repository's build or update: the same call, which only redoes what changed.
export function indexArgs(repo: string): string[] {
  return ['cli', '--quiet', 'index_repository', '--repo-path', repo];
}

export interface IndexData {
  repo: string;
  why: 'first' | 'changed' | 'nightly';
}

// One repository's index built or updated; what it did, for the job's result. It never throws: a repository's failure
// is kept with it (its row on the Sign-ins page), a missing program pauses the index, so no job fails or retries.
export async function runIndex(
  ctx: Ctx,
  data: IndexData,
  cancelled: AbortSignal,
  runner: Runner = realRunner(ctx),
): Promise<string> {
  if (!on(ctx)) return 'the code index is off';
  const why = await paused(ctx);
  if (why) return `paused: ${why}`;
  const { repo } = data;
  try {
    return await build(ctx, repo, cancelled, runner);
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    remember(ctx, repo, { fingerprint: '', ok: false, error: text, version: (await version(ctx)) ?? '' });
    return `failed: ${text}`;
  }
}

async function build(ctx: Ctx, repo: string, cancelled: AbortSignal, runner: Runner): Promise<string> {
  const now = await fingerprint(ctx, repo);
  if (now === null) return `${repo} is no repository's main checkout`;
  const last = indexed(ctx)[repo];
  const fresh = hasIndex(ctx, repo);
  if (fresh && last?.ok && last.fingerprint === now) return 'already up to date';
  // its settings live with its indexes: set again in case those were removed
  const unset = await configure(ctx);
  if (unset) throw new Error(unset);
  const before = await statusPaths(ctx, repo);
  const ran = await runner(indexArgs(repo), cancelled);
  if (ran.code === EXIT_MISSING) {
    // the program by name ("agent-throttle-run could not start"), from Bun's "... '/path/to/it'" or "... "it""
    const program = /['"]([^'"]+)['"]/.exec(ran.out)?.[1];
    await pause(
      ctx,
      program ? `${basename(program)} could not start` : 'a program the index runs with could not start',
    );
    return `paused: ${ran.out}`;
  }
  const left = leaked(before, await statusPaths(ctx, repo));
  const ver = (await version(ctx)) ?? '';
  // a failed run is remembered at the state it left, so only a later change (or a new version) tries it again
  const failed = async (error: string): Promise<string> => {
    remember(ctx, repo, { fingerprint: (await fingerprint(ctx, repo)) ?? now, ok: false, error, version: ver });
    return `failed: ${error}`;
  };
  if (left.length) return failed(`the code index wrote into the repository: ${left.join(', ')}`);
  if (ran.oom) {
    remember(ctx, repo, { fingerprint: now, ok: false, oom: memoryCeilingMb(), version: ver });
    return `${PROGRAM} ${ran.out}; the nightly run tries again`;
  }
  if (ran.code !== 0) return failed(`${PROGRAM} ended with ${ran.code}: ${ran.out}`);
  remember(ctx, repo, { fingerprint: now, ok: true });
  return fresh ? 'updated' : 'indexed';
}

// The repositories to index now: new ones, and those changed since their index whose project had a chat turn end
// since, once DEBOUNCE_S has passed (`nightly`: every changed one, and those that ran out of memory). A failed one is
// tried again at once under a new version, and one that ran out of memory under a higher ceiling.
export async function due(ctx: Ctx, nightly = false): Promise<IndexData[]> {
  if (!on(ctx) || (await paused(ctx))) return [];
  const seen = indexed(ctx);
  const ver = (await version(ctx)) ?? '';
  const ceiling = memoryCeilingMb();
  const out: IndexData[] = [];
  for (const p of projects(ctx)) {
    const last = seen[p.repo];
    const again = last !== undefined && !last.ok && (last.version !== ver || (last.oom ?? ceiling) < ceiling);
    const has = hasIndex(ctx, p.repo);
    // built once but its index is gone (removed, or built by the program before): at once
    const lost = last?.ok === true && !has;
    if (last && !nightly && !again && !lost) {
      if (last.oom !== undefined) continue;
      if (p.turnEnded <= last.at || ctx.now() - last.at < DEBOUNCE_S) continue;
    }
    const now = await fingerprint(ctx, p.repo);
    if (now === null) continue;
    // a run that failed is tried again once the repository changes
    if (!last) out.push({ repo: p.repo, why: 'first' });
    else if (again || lost || last.oom !== undefined || last.fingerprint !== now)
      out.push({ repo: p.repo, why: nightly ? 'nightly' : has ? 'changed' : 'first' });
  }
  return out;
}

export function dedupeId(repo: string): string {
  return `index-${createHash('sha256').update(repo).digest('hex').slice(0, 16)}`;
}

export async function enqueue(queue: Queue, list: readonly IndexData[]): Promise<void> {
  for (const d of list) await add(queue, codeIndex, d, { deduplication: { id: dedupeId(d.repo) } });
}

// Each minute: the repositories due get their job (a repository already waiting is not added twice), and the server
// follows the program appearing or going (the host agent's installs after its Accounts app started).
export function indexLoop(ctx: Ctx, queue: Queue): () => void {
  const followInstall = followInstalled(ctx);
  const tick = async (): Promise<void> => {
    try {
      await followInstall();
      await enqueue(queue, await due(ctx));
    } catch (error) {
      ctx.log.warn('code index: finding the repositories to index failed:', error);
    }
  };
  void tick();
  const timer = setInterval(() => void tick(), LOOP_MS);
  return () => {
    clearInterval(timer);
  };
}

// At start, before its worker: the code-index queue emptied (failed jobs, ones waiting on a retry, a build the restart
// stopped, and the keys that kept a repository from being queued again), so a start or a new setup (the program
// installed, a higher memory ceiling) queues each due build at once. Only its own queue: no other job is touched.
export async function clearIndexQueue(queue: Queue): Promise<void> {
  await obliterateAll(queue);
}

export async function scheduleNightly(queue: Queue): Promise<void> {
  await queue.upsertJobScheduler(
    codeIndexNightly.name,
    { pattern: NIGHTLY },
    { name: codeIndexNightly.name, data: {}, opts: codeIndexNightly.options },
  );
}

export interface Status {
  on: boolean;
  detail: string; // the switch's line: what the index is doing
  paused?: string; // why no build runs at all, and how it gets fixed
  notIndexed: { name: string; why: string }[]; // the repositories whose build failed or ran out of memory, a line each
  updated?: number; // epoch seconds of the newest index, which the page shows as "updated 4 min ago"
}

// A failed repository's line: why, shortened to its first line.
function whyNot(entry: Entry): string {
  if (entry.oom !== undefined) return OUT_OF_MEMORY;
  const first = (entry.error ?? 'The build failed').split('\n')[0] ?? '';
  const short = first.length > 160 ? `${first.slice(0, 159)}…` : first;
  return `${short}; tries again once it changes`;
}

// What it knows about the agent's current projects (a removed project's entry is left out).
function current(ctx: Ctx): [string, Entry][] {
  const seen = indexed(ctx);
  return projects(ctx).flatMap((p) => {
    const entry = seen[p.repo];
    return entry ? [[p.repo, entry] as [string, Entry]] : [];
  });
}

const FIX =
  'agentctl update on the host reinstalls it, or agentctl doctor says what is wrong; indexing then starts again on its own.';

// The switch and its line (the running job's repository, else how many are indexed), and the repositories that failed
// or ran out of memory.
export async function status(ctx: Ctx, queue: Queue | undefined): Promise<Status> {
  if (!on(ctx))
    return { on: false, detail: 'Chats find their way around repositories by reading files.', notIndexed: [] };
  const why = await paused(ctx);
  if (why) return { on: true, detail: 'Indexing is paused', paused: `${capital(why)}. ${FIX}`, notIndexed: [] };
  const all = current(ctx).toSorted(([a], [b]) => nameOf(a).localeCompare(nameOf(b)));
  const notIndexed = all.flatMap(([repo, s]) => (s.ok ? [] : [{ name: nameOf(repo), why: whyNot(s) }]));
  const [job] = queue ? await queue.getActive(0, 0) : [];
  const parsed = codeIndex.schema.safeParse(job?.data);
  if (job && parsed.success) return { on: true, detail: `Indexing ${nameOf(parsed.data.repo)}`, notIndexed };
  const done = all.filter(([repo, s]) => s.ok && hasIndex(ctx, repo));
  const [first] = done;
  if (first) {
    const what = done.length === 1 ? nameOf(first[0]) : `${done.length} projects`;
    const updated = Math.max(...done.map(([, s]) => s.at));
    return { on: true, detail: `${what} indexed`, notIndexed, updated };
  }
  const waiting = notIndexed.length
    ? 'Nothing indexed yet.'
    : 'Your T3 projects’ repositories get indexed in the background.';
  return { on: true, detail: waiting, notIndexed };
}

// The code index in counts, for the agent's summary: no project names, since anyone who sees the agent sees it.
// `attention` is the one thing the owner can act on (the hub's one Needs you item for it), or null.
export async function health(ctx: Ctx, queue: Queue | undefined): Promise<CodeIndexHealth> {
  const repos = projects(ctx);
  const all = current(ctx);
  const jobs = queue ? await queue.getJobs(['active', 'waiting', 'delayed', 'prioritized']) : [];
  const states = await Promise.all(jobs.filter((j) => j.name === codeIndex.name).map((j) => j.getState()));
  const why = on(ctx) ? await paused(ctx) : '';
  const failed = all.filter(([, s]) => !s.ok).length;
  const plural = failed === 1 ? 'project' : 'projects';
  // short enough for a phone after the agent's name; paths and details are on the Sign-ins rows
  const attention = !on(ctx)
    ? null
    : why
      ? { title: 'code index paused', detail: pausedLine(why) }
      : failed
        ? { title: `${failed} ${plural} not indexed`, detail: 'Open Sign-ins to see which and why' }
        : null;
  return {
    on: on(ctx),
    version: await version(ctx),
    projects: repos.length,
    indexed: all.filter(([repo, s]) => s.ok && hasIndex(ctx, repo)).length,
    building: states.filter((s) => s === 'active').length,
    queued: states.filter((s) => s !== 'active').length,
    notIndexed: failed,
    paused: why || null,
    attention,
  };
}

// A pause in a few plain words, without paths, and what fixes it: "the code index is missing; agentctl update
// reinstalls it".
export function pausedLine(why: string): string {
  if (why.startsWith('the code index (') && why.includes(' is not installed'))
    return 'the code index is missing; agentctl update reinstalls it';
  if (why.startsWith('the code index (') && why.endsWith(' does not start'))
    return 'the code index does not start; agentctl update reinstalls it';
  return `${why.replace(/ at \/\S+/g, '').slice(0, 80)}; agentctl doctor says how to fix it`;
}

function capital(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function nameOf(repo: string): string {
  return repo.split('/').at(-1) ?? repo;
}
