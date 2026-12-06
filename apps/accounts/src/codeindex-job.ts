// Keeps the code index (codeindex.ts) current: one job per T3 project repository on the agent's `code-index` queue, one
// at a time, at the lowest priority (agent-throttle-run: nice 19 and the host broker's memory admission; ionice idle).
// A repository is indexed the first time it is seen, again after a chat turn ends in its project with the repository
// changed (at most every 10 minutes), and nightly. No watcher and no git hook: a resident process per agent costs RAM.
// A repository over MAX_FILES is skipped: indexing it would take more memory than the host can spare.
// The index never reaches a repository: `.repowise/` is hidden by the repository's .git/info/exclude (its worktrees
// share it), and a run that leaves anything of repowise's in `git status` fails.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { Job, Queue } from 'bullmq';
import { UnrecoverableError } from 'bullmq';
import { add } from '@agentlab/queue';
import { Project, readT3, Run, Thread, epoch } from '@agentlab/t3db';
import { eq, isNull, max } from 'drizzle-orm';
import { z } from 'zod';
import { ENV, on, REPOWISE } from './codeindex.ts';
import type { Ctx } from './ctx.ts';
import { readJsonLoose, writeText } from './files.ts';
import { codeIndex, codeIndexNightly } from './queue.ts';

export const DEBOUNCE_S = 600; // a repository is updated at most this often after chat turns
export const NIGHTLY = '30 3 * * *';
export const LOOP_MS = 60_000;
// a wedged index is stopped so it can't hold the queue (django, 7,105 files, took 12 min on 2 CPUs)
export const RUN_LIMIT_MS = 45 * 60_000;
// one parse worker peaked at 1167 MB for 1,033 files and 1872 MB for 7,105: about 1.4 GB at this many tracked files
export const MAX_FILES = 3000;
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
// one parse and one git worker: the peaks above; more workers took agentlab to 1652 MB
const INDEX_ENV = { ...ENV, REPOWISE_PARSE_WORKERS: '1', REPOWISE_GIT_WORKERS: '1' };

// skipped: the tracked files of a repository too big to index
const Indexed = z.record(
  z.string(),
  z.object({ fingerprint: z.string(), at: z.number(), ok: z.boolean(), skipped: z.number().optional() }),
);
type Indexed = z.infer<typeof Indexed>;

export function indexed(ctx: Ctx): Indexed {
  const parsed = Indexed.safeParse(readJsonLoose(ctx.paths.codeIndex) ?? {});
  return parsed.success ? parsed.data : {};
}

function remember(ctx: Ctx, repo: string, fingerprint: string, ok: boolean, skipped?: number): void {
  const entry = { fingerprint, at: ctx.now(), ok, ...(skipped === undefined ? {} : { skipped }) };
  writeText(ctx.paths.codeIndex, JSON.stringify({ ...indexed(ctx), [repo]: entry }));
}

async function trackedFiles(ctx: Ctx, repo: string): Promise<number> {
  const out = (await git(ctx, repo, 'ls-files', '-z')) ?? '';
  return out.split('\0').filter(Boolean).length;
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

// A runner of `command` (repowise, or a stand-in in tests) that is stopped after `limitMs`.
export const spawnRunner =
  (command: readonly string[], limitMs: number): Runner =>
  async (argv, repo, progress, cancelled) => {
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
    const late = { timedOut: false };
    const timer = setTimeout(() => {
      late.timedOut = true;
      stop();
    }, limitMs);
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
    cancelled.removeEventListener('abort', stop);
    process.removeListener('exit', stop);
    const tail = (await stderr).trim().split('\n').slice(-20).join('\n');
    const out = late.timedOut ? `stopped after ${Math.round(limitMs / 1000)} s, still running\n${tail}`.trim() : tail;
    return { code, out, written };
  };

// repowise at the lowest priority: the host broker's memory admission and nice 19, and idle I/O
export const realRunner = spawnRunner(['agent-throttle-run', 'repowise', 'ionice', '-c3', REPOWISE], RUN_LIMIT_MS);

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
  runner: Runner = realRunner,
): Promise<string> {
  if (!on(ctx)) return 'the code index is off';
  const { repo } = data;
  const now = await fingerprint(ctx, repo);
  if (now === null) return `${repo} is no repository's main checkout`;
  const last = indexed(ctx)[repo];
  const fresh = hasIndex(repo);
  if (fresh && last?.ok && last.fingerprint === now) return 'already up to date';
  const files = await trackedFiles(ctx, repo);
  if (files > MAX_FILES) {
    remember(ctx, repo, now, false, files);
    return `Not indexed: ${tooBig(files)}`;
  }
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
  // 2: finished with gaps it names (a file it could not parse); the index answers for the rest
  if (ran.code !== 0 && ran.code !== 2) {
    await failed();
    throw new Error(`repowise ${argv[0] ?? ''} ended with ${ran.code}: ${ran.out}`);
  }
  remember(ctx, repo, now, true);
  return fresh ? 'updated' : 'indexed';
}

// The repositories to index now: new ones, and those changed since their index whose project had a chat turn end
// since, once DEBOUNCE_S has passed (`nightly`: every changed one).
export async function due(ctx: Ctx, nightly = false): Promise<IndexData[]> {
  if (!on(ctx)) return [];
  const seen = indexed(ctx);
  const out: IndexData[] = [];
  for (const p of projects(ctx)) {
    const last = seen[p.repo];
    if (last && !nightly && (p.turnEnded <= last.at || ctx.now() - last.at < DEBOUNCE_S)) continue;
    const now = await fingerprint(ctx, p.repo);
    if (now === null) continue;
    // a run that failed is tried again once the repository changes (or its index went missing after it worked)
    if (!last) out.push({ repo: p.repo, why: 'first' });
    else if (last.fingerprint !== now || (last.ok && !hasIndex(p.repo)))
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

// Each minute: the repositories due get their job (a repository already waiting is not added twice).
export function indexLoop(ctx: Ctx, queue: Queue): () => void {
  const tick = async (): Promise<void> => {
    try {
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
  skipped: { name: string; why: string }[]; // the repositories too big to index, each a line of its own
  updated?: number; // epoch seconds of the newest index, which the page shows as "updated 4 min ago"
}

// The switch and its line (the running job's repository and progress, else how many are indexed), and the
// repositories it skipped.
export async function status(ctx: Ctx, queue: Queue | undefined): Promise<Status> {
  if (!on(ctx)) return { on: false, detail: 'Chats find their way around repositories by reading files.', skipped: [] };
  const all = Object.entries(indexed(ctx)).toSorted(([a], [b]) => nameOf(a).localeCompare(nameOf(b)));
  const skipped = all.flatMap(([repo, s]) =>
    s.skipped === undefined ? [] : [{ name: nameOf(repo), why: tooBig(s.skipped) }],
  );
  const [job] = queue ? await queue.getActive(0, 0) : [];
  const parsed = codeIndex.schema.safeParse(job?.data);
  if (job && parsed.success) {
    const progress = typeof job.progress === 'number' ? ` · ${job.progress}%` : '';
    return { on: true, detail: `Indexing ${nameOf(parsed.data.repo)}${progress}`, skipped };
  }
  const done = all.filter(([repo, s]) => s.ok && hasIndex(repo));
  const [first] = done;
  if (first) {
    const what = done.length === 1 ? nameOf(first[0]) : `${done.length} projects`;
    const updated = Math.max(...done.map(([, s]) => s.at));
    return { on: true, detail: `${what} indexed`, skipped, updated };
  }
  const waiting = skipped.length
    ? 'Nothing indexed yet.'
    : 'Your T3 projects’ repositories get indexed in the background.';
  return { on: true, detail: waiting, skipped };
}

function nameOf(repo: string): string {
  return repo.split('/').at(-1) ?? repo;
}

// a word joiner (U+2060) after the hyphen keeps "3,000-file" on one line when the hub wraps it
export const JOIN = String.fromCodePoint(0x2060);

export function tooBig(files: number): string {
  return `${files.toLocaleString('en-US')} files, over the ${MAX_FILES.toLocaleString('en-US')}-${JOIN}file limit`;
}
