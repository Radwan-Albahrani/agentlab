// Keeps the code index (codeindex.ts) current: one job per T3 project repository on the agent's `code-index` queue, one
// at a time, at the lowest priority (nice 19 and ionice idle; in an agent also the host broker's memory admission).
// A repository is indexed the first time it is seen, again after a chat turn ends in its project with the repository
// changed (at most every 10 minutes), and nightly. No watcher and no git hook: a resident process per agent costs RAM.
// Every repository is indexed, big ones too: a build over its memory ceiling (memoryCeilingMb) is killed on its own,
// never the agent, and that repository waits for the nightly run.
// The index never reaches a repository: `.repowise/` is hidden by the repository's .git/info/exclude (its worktrees
// share it), and a run that leaves anything of repowise's in `git status` fails.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { Job, Queue } from 'bullmq';
import { UnrecoverableError } from 'bullmq';
import { add } from '@agentlab/queue';
import { Project, readT3, Run, Thread, epoch } from '@agentlab/t3db';
import { eq, isNull, max } from 'drizzle-orm';
import { z } from 'zod';
import { ENV, followInstalled, installed, on } from './codeindex.ts';
import type { Ctx } from './ctx.ts';
import { readJsonLoose, writeText } from './files.ts';
import { codeIndex, codeIndexNightly } from './queue.ts';

export const DEBOUNCE_S = 600; // a repository is updated at most this often after chat turns
export const NIGHTLY = '30 3 * * *';
export const LOOP_MS = 60_000;
// a wedged index is stopped so it can't hold the queue (django, 7,105 files, took 12 min on 2 CPUs)
export const RUN_LIMIT_MS = 45 * 60_000;
// one parse worker peaked at 1167 MB on agentlab (1,033 files) and 1872 MB on django (7,105): room for both
export const MEMORY_CEILING_MB = 2560;
export const MEMORY_SHARE = 0.4; // of the agent's own memory limit, when that is lower
export const WATCH_MS = 2000;
export const OUT_OF_MEMORY = 'Ran out of memory while indexing; tries again tonight';
export const INDEX_DIR = '.repowise';
export const EXCLUDE_LINE = `/${INDEX_DIR}/`;
// What repowise writes into a repository when nothing stops it (its editor setup, agent files and hook).
const ITS_FILES = [
  INDEX_DIR,
  '.repowiseignore',
  'CLAUDE.md',
  '.claude/',
  'AGENTS.md',
  '.mcp.json',
  '.vscode/',
  '.codex/',
  '.github/copilot-instructions.md',
];
const SKIPPED = ['node_modules/', 'dist/', '*.min.js', '*.lock', 'bun.lock', 'package-lock.json', 'pnpm-lock.yaml'];
// index only: no model, no editor setup, no agent files, no hooks; every choice is kept in .repowise/config.yaml
const INIT = [
  'init',
  '--yes',
  '--no-prose',
  '--no-editor-setup',
  '--no-hook',
  '--no-claude-md',
  '--no-agents',
  '--no-codex',
  '--no-distill-hook',
  '--no-workspace',
  ...SKIPPED.flatMap((p) => ['-x', p]),
];
// the graph and git facts only: 27 s on agentlab, where the full update took 37 s
const UPDATE = ['update', '--index-only', '--no-agents', '--no-workspace', '--working-tree'];
const STAGES = ['ingestion', 'analysis', 'generation', 'persistence'];
// one parse and one git worker: the peaks above; more workers took agentlab to 1652 MB. Commit history is scanned
// inside the run (the next update takes what is left) instead of by a detached drain in a session of its own, which
// the memory ceiling and the job's kill could not reach (seen holding 165 MB after the run ended).
const INDEX_ENV = {
  ...ENV,
  REPOWISE_PARSE_WORKERS: '1',
  REPOWISE_GIT_WORKERS: '1',
  REPOWISE_COMMIT_HEALTH_BACKGROUND: '0',
};

// oom: its last build was killed at the memory ceiling, so only the nightly run tries it again
const Indexed = z.record(
  z.string(),
  z.object({ fingerprint: z.string(), at: z.number(), ok: z.boolean(), oom: z.boolean().optional() }),
);
type Indexed = z.infer<typeof Indexed>;

export function indexed(ctx: Ctx): Indexed {
  const parsed = Indexed.safeParse(readJsonLoose(ctx.paths.codeIndex) ?? {});
  return parsed.success ? parsed.data : {};
}

function remember(ctx: Ctx, repo: string, fingerprint: string, ok: boolean, oom = false): void {
  const entry = { fingerprint, at: ctx.now(), ok, ...(oom ? { oom } : {}) };
  writeText(ctx.paths.codeIndex, JSON.stringify({ ...indexed(ctx), [repo]: entry }));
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

// The memory a process group holds, in MB: its processes' proportional share (so shared pages count once) of anonymous
// and shared memory, which can't be dropped the way mapped files can; the measured peaks above are the same kind.
export function groupMemoryMb(pgid: number, proc = '/proc'): number {
  let kb = 0;
  for (const pid of readdirSync(proc).filter((d) => /^\d+$/.test(d))) {
    try {
      const stat = readFileSync(join(proc, pid, 'stat'), 'utf8');
      // after the command's closing parenthesis: state, parent, process group
      if (Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[2]) !== pgid) continue;
      const rollup = readFileSync(join(proc, pid, 'smaps_rollup'), 'utf8');
      for (const kind of ['Anon', 'Shmem'])
        kb += Number(new RegExp(`^Pss_${kind}:\\s+(\\d+)`, 'm').exec(rollup)?.[1] ?? 0);
    } catch {
      // ended meanwhile, or not ours to read
    }
  }
  return kb / 1024;
}

export function hasIndex(repo: string): boolean {
  return existsSync(join(repo, INDEX_DIR, 'wiki.db'));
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
// top folder or is a worktree (worktrees read their main checkout's index).
export async function fingerprint(ctx: Ctx, repo: string): Promise<string | null> {
  const where = await git(ctx, repo, 'rev-parse', '--show-toplevel', '--git-dir', '--git-common-dir');
  const [top, gitDir, common] = (where ?? '').trim().split('\n');
  if (!top || resolve(top) !== repo || resolve(repo, gitDir ?? '') !== resolve(repo, common ?? '')) return null;
  const head = (await git(ctx, repo, 'rev-parse', '--verify', '--quiet', 'HEAD')) ?? '';
  const changed = await git(ctx, repo, 'status', '--porcelain=v1', '-z');
  if (changed === null) return null;
  return createHash('sha256').update(head).update('\0').update(changed).digest('hex').slice(0, 16);
}

async function commonDir(ctx: Ctx, repo: string): Promise<string> {
  const common = (await git(ctx, repo, 'rev-parse', '--git-common-dir'))?.trim();
  if (!common) throw new Error(`${repo} is no git repository`);
  return resolve(repo, common);
}

// .repowise/ in the repository's own exclude file (shared by its worktrees), never in a .gitignore anyone commits.
export async function hideIndex(ctx: Ctx, repo: string): Promise<void> {
  const exclude = join(await commonDir(ctx, repo), 'info', 'exclude');
  const text = existsSync(exclude) ? readFileSync(exclude, 'utf8') : '';
  if (text.split('\n').includes(EXCLUDE_LINE)) return;
  mkdirSync(dirname(exclude), { recursive: true });
  writeText(exclude, `${text}${text && !text.endsWith('\n') ? '\n' : ''}${EXCLUDE_LINE}\n`);
}

// `git status` paths (untracked ones in full, ignored ones left out).
async function statusPaths(ctx: Ctx, repo: string): Promise<Set<string>> {
  const out = (await git(ctx, repo, 'status', '--porcelain=v1', '-z', '--untracked-files=all')) ?? '';
  return new Set(out.split('\0').flatMap((e) => (e.length > 3 ? [e.slice(3)] : [])));
}

function itsFile(path: string): boolean {
  return ITS_FILES.some((f) => (f.endsWith('/') ? path.startsWith(f) : path === f || path.startsWith(`${f}/`)));
}

// What the run left in `git status` that repowise writes: never allowed.
export function leaked(before: ReadonlySet<string>, after: ReadonlySet<string>): string[] {
  return [...after].filter((p) => !before.has(p) && itsFile(p)).toSorted();
}

// Its post-commit hook, if it installed one after all (a hook is no file `git status` shows).
async function hookLeft(ctx: Ctx, repo: string): Promise<string[]> {
  const hook = join(await commonDir(ctx, repo), 'hooks', 'post-commit');
  return existsSync(hook) && readFileSync(hook, 'utf8').includes('repowise') ? [hook] : [];
}

export interface Ran {
  code: number;
  out: string; // the tail of what it printed on stderr
  written: string[]; // files its summary says it wrote
  oom?: boolean; // killed at its memory ceiling
}

// Runs repowise in `repo`, telling `progress` its percentage; ends it when `cancelled` aborts.
export type Runner = (
  argv: string[],
  repo: string,
  progress: (percent: number) => void,
  cancelled: AbortSignal,
) => Promise<Ran>;

const Event = z.looseObject({
  event: z.string(),
  stage: z.string().optional(),
  completed: z.number().nullable().optional(),
  total: z.number().nullable().optional(),
  files_written: z.array(z.string()).optional(),
});

// Its --progress json events read into a percentage: four stages, each a quarter, its current phase's share within.
// `at` carries the stage from one batch of lines to the next.
export function readProgress(lines: Iterable<string>, at: { stage: number }): { percent: number; written: string[] } {
  let percent = (at.stage / STAGES.length) * 100;
  let written: string[] = [];
  for (const line of lines) {
    let parsed;
    try {
      parsed = Event.safeParse(JSON.parse(line));
    } catch {
      continue;
    }
    if (!parsed.success) continue;
    const e = parsed.data;
    if (e.event === 'stage' && e.stage) at.stage = Math.max(0, STAGES.indexOf(e.stage));
    const share = e.event === 'phase' && e.total ? Math.min(1, (e.completed ?? 0) / e.total) : 0;
    percent = ((at.stage + share) / STAGES.length) * 100;
    if (e.event === 'summary') written = e.files_written ?? [];
  }
  return { percent, written };
}

export interface Limits {
  limitMs: number; // stopped after this long
  memoryMb: number; // killed once its process group uses more
  watchMs?: number; // how often its memory is read
}

// A runner of `command` (repowise, or a stand-in in tests) that is stopped at its limits.
export const spawnRunner =
  (command: readonly string[], limits: () => Limits): Runner =>
  async (argv, repo, progress, cancelled) => {
    const { limitMs, memoryMb, watchMs = WATCH_MS } = limits();
    const proc = Bun.spawn([...command, ...argv, '--progress', 'json'], {
      cwd: repo,
      env: { ...process.env, ...INDEX_ENV },
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      detached: true, // its own process group: a cancel, the time limit or our exit ends all of it
    });
    const stop = (): void => {
      try {
        process.kill(-proc.pid, 'SIGKILL');
      } catch {
        // already gone
      }
    };
    cancelled.addEventListener('abort', stop, { once: true });
    process.once('exit', stop);
    const late = { timedOut: false, oom: false };
    const timer = setTimeout(() => {
      late.timedOut = true;
      stop();
    }, limitMs);
    // the container's cgroup is read-only and an address-space limit (ulimit -v) stops its threads starting, so the
    // memory is watched from here
    const watch = setInterval(() => {
      if (groupMemoryMb(proc.pid) <= memoryMb) return;
      late.oom = true;
      stop();
    }, watchMs);
    const at = { stage: 0 };
    let written: string[] = [];
    let rest = '';
    const stderr = new Response(proc.stderr).text();
    for await (const chunk of proc.stdout.pipeThrough(new TextDecoderStream())) {
      const lines = (rest + chunk).split('\n');
      rest = lines.pop() ?? '';
      const read = readProgress(lines, at);
      if (read.written.length) written = read.written;
      progress(read.percent);
    }
    const code = await proc.exited;
    clearTimeout(timer);
    clearInterval(watch);
    cancelled.removeEventListener('abort', stop);
    process.removeListener('exit', stop);
    const tail = (await stderr).trim().split('\n').slice(-20).join('\n');
    const why = late.oom
      ? `killed over its ${memoryMb} MB memory ceiling`
      : late.timedOut
        ? `stopped after ${Math.round(limitMs / 1000)} s, still running`
        : '';
    return { code, out: `${why}\n${tail}`.trim(), written, oom: late.oom };
  };

// repowise at the lowest priority: nice 19 and idle I/O, in an agent through agent-throttle-run (the host broker's
// memory admission); the host agent runs beside the broker, not under it, so nice alone
export function lowest(repowise: string, throttle: string | null = Bun.which('agent-throttle-run')): string[] {
  const nice = throttle ? [throttle, 'repowise'] : ['nice', '-n', '19'];
  return [...nice, 'ionice', '-c3', repowise];
}

export const realRunner = (repowise: string): Runner =>
  spawnRunner(lowest(repowise), () => ({ limitMs: RUN_LIMIT_MS, memoryMb: memoryCeilingMb() }));

export interface IndexData {
  repo: string;
  why: 'first' | 'changed' | 'nightly';
}

// One repository's index built or updated; what it did, for the job's result.
export async function runIndex(
  ctx: Ctx,
  data: IndexData,
  job: Pick<Job, 'updateProgress'> | undefined,
  cancelled: AbortSignal,
  runner: Runner = realRunner(ctx.env.repowise),
): Promise<string> {
  if (!on(ctx)) return 'the code index is off';
  if (!installed(ctx)) return `repowise is not installed at ${ctx.env.repowise}`;
  const { repo } = data;
  const now = await fingerprint(ctx, repo);
  if (now === null) return `${repo} is no repository's main checkout`;
  const last = indexed(ctx)[repo];
  const fresh = hasIndex(repo);
  if (fresh && last?.ok && last.fingerprint === now) return 'already up to date';
  await hideIndex(ctx, repo);
  const before = await statusPaths(ctx, repo);
  const hadHook = (await hookLeft(ctx, repo)).length > 0;
  const argv = fresh ? UPDATE : INIT;
  let shown = -1;
  const progress = (p: number): void => {
    if (Math.floor(p) === shown) return;
    shown = Math.floor(p);
    void job?.updateProgress(shown).catch(() => undefined);
  };
  const ran = await runner(argv, repo, progress, cancelled);
  const left = [
    ...leaked(before, await statusPaths(ctx, repo)),
    ...ran.written,
    ...(hadHook ? [] : await hookLeft(ctx, repo)),
  ];
  // a failed run is remembered at the state it left, so only a later change tries it again
  const failed = async (): Promise<void> => {
    remember(ctx, repo, (await fingerprint(ctx, repo)) ?? now, false);
  };
  if (left.length) {
    await failed();
    throw new UnrecoverableError(`repowise wrote into ${repo}: ${left.join(', ')}`);
  }
  if (ran.oom) {
    remember(ctx, repo, now, false, true);
    throw new UnrecoverableError(`repowise ${argv[0] ?? ''} ${ran.out}; the nightly run tries again`);
  }
  // 2: finished with gaps it names (a file it could not parse); the index answers for the rest
  if (ran.code !== 0 && ran.code !== 2) {
    await failed();
    throw new Error(`repowise ${argv[0] ?? ''} ended with ${ran.code}: ${ran.out}`);
  }
  remember(ctx, repo, now, true);
  return fresh ? 'updated' : 'indexed';
}

// The repositories to index now: new ones, and those changed since their index whose project had a chat turn end
// since, once DEBOUNCE_S has passed (`nightly`: every changed one, and those that ran out of memory).
export async function due(ctx: Ctx, nightly = false): Promise<IndexData[]> {
  if (!on(ctx) || !installed(ctx)) return [];
  const seen = indexed(ctx);
  const out: IndexData[] = [];
  for (const p of projects(ctx)) {
    const last = seen[p.repo];
    if (last?.oom && !nightly) continue;
    if (last && !nightly && (p.turnEnded <= last.at || ctx.now() - last.at < DEBOUNCE_S)) continue;
    const now = await fingerprint(ctx, p.repo);
    if (now === null) continue;
    // a run that failed is tried again once the repository changes (or its index went missing after it worked)
    if (!last) out.push({ repo: p.repo, why: 'first' });
    else if (last.oom || last.fingerprint !== now || (last.ok && !hasIndex(p.repo)))
      out.push({ repo: p.repo, why: nightly ? 'nightly' : 'changed' });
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
// follows repowise appearing or going (the host agent's installs after its Accounts app started).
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
  notIndexed: { name: string; why: string }[]; // the repositories whose build ran out of memory, a line each
  updated?: number; // epoch seconds of the newest index, which the page shows as "updated 4 min ago"
}

// The switch and its line (the running job's repository and progress, else how many are indexed), and the
// repositories that ran out of memory.
export async function status(ctx: Ctx, queue: Queue | undefined): Promise<Status> {
  if (!on(ctx))
    return { on: false, detail: 'Chats find their way around repositories by reading files.', notIndexed: [] };
  if (!installed(ctx)) return { on: true, detail: 'Waiting for repowise to be installed.', notIndexed: [] };
  const all = Object.entries(indexed(ctx)).toSorted(([a], [b]) => nameOf(a).localeCompare(nameOf(b)));
  const notIndexed = all.flatMap(([repo, s]) => (s.oom ? [{ name: nameOf(repo), why: OUT_OF_MEMORY }] : []));
  const [job] = queue ? await queue.getActive(0, 0) : [];
  const parsed = codeIndex.schema.safeParse(job?.data);
  if (job && parsed.success) {
    const progress = typeof job.progress === 'number' ? ` · ${job.progress}%` : '';
    return { on: true, detail: `Indexing ${nameOf(parsed.data.repo)}${progress}`, notIndexed };
  }
  const done = all.filter(([repo, s]) => s.ok && hasIndex(repo));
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

function nameOf(repo: string): string {
  return repo.split('/').at(-1) ?? repo;
}
