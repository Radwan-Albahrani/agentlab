// Ported from host/tests/test_host.py: Dedupe, BuildCachesAndTranscripts, Janitor, Trim, CleanupEvent, ScratchBuilds,
// WorktreeNotice (the agent image's agent-worktree-remove, which the janitor feeds).
import { describe, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { dedupe } from '../src/janitor/dedupe.ts';
import * as janitor from '../src/janitor/janitor.ts';
import { fakeHost, write } from './helpers.ts';

const DAY = 86400;

function put(root: string, rel: string, data: string | Uint8Array, ageS = 7200): string {
  const p = join(root, rel);
  mkdirSync(join(p, '..'), { recursive: true });
  writeFileSync(p, data);
  const t = Date.now() / 1000 - ageS;
  utimesSync(p, t, t);
  return p;
}

const ino = (p: string): number => statSync(p).ino;

describe('dedupe', () => {
  test('identical package files across worktrees become one', () => {
    const ws = mkdtempSync(join(tmpdir(), 'dd-'));
    const big = 'x'.repeat(8192);
    const a = put(ws, 'worktrees/app/t3-1/node_modules/react/index.js', big);
    const b = put(ws, 'worktrees/app/t3-2/node_modules/react/index.js', big);
    const c = put(ws, 'app/packages/ui/node_modules/react/index.js', big);
    const other = put(ws, 'worktrees/app/t3-2/node_modules/vue/index.js', 'y'.repeat(8192));
    expect(dedupe([ws])).toEqual([2, 2 * 8192]);
    expect(new Set([a, b, c].map(ino)).size).toBe(1);
    expect(ino(other)).not.toBe(ino(a));
    expect(dedupe([ws])).toEqual([0, 0]);
  });

  test('source files, fresh installs and dry runs are left alone', () => {
    const ws = mkdtempSync(join(tmpdir(), 'dd-'));
    const big = 'z'.repeat(8192);
    const src = [put(ws, 'worktrees/app/t3-1/src/data.json', big), put(ws, 'worktrees/app/t3-2/src/data.json', big)];
    const fresh = [
      put(ws, 'worktrees/app/t3-1/node_modules/x/a.js', big, 10),
      put(ws, 'worktrees/app/t3-2/node_modules/x/a.js', big, 10),
    ];
    const old = [put(ws, 'a/node_modules/y/b.js', `${big}1`), put(ws, 'b/node_modules/y/b.js', `${big}1`)];
    expect(dedupe([ws], true)).toEqual([1, 8193]);
    for (const pair of [src, fresh, old]) expect(ino(pair[0] ?? '')).not.toBe(ino(pair[1] ?? ''));
  });

  test("copies in home and bun's own cache share with the workspace; transcripts are never walked", () => {
    const ws = mkdtempSync(join(tmpdir(), 'dd-'));
    const big = 'w'.repeat(8192);
    const inWs = put(ws, 'workspace/app/node_modules/next/dist/server.js', big);
    const copy = put(ws, 'home/r3/w1/node_modules/next/dist/server.js', big); // a chat's full copy of the repo
    const cache = put(ws, 'home/.bun/install/cache/next@15.0.0/dist/server.js', big);
    const skipped = put(ws, 'home/.claude/projects/x/node_modules/a.js', big);
    const [linked] = dedupe([join(ws, 'workspace'), join(ws, 'home')]);
    expect(linked).toBe(2);
    expect(new Set([inWs, copy, cache].map(ino)).size).toBe(1);
    expect(ino(skipped)).not.toBe(ino(inWs));
  });
});

describe('build caches and transcripts', () => {
  const now = Date.now() / 1000;
  const putAged = (root: string, rel: string, days: number): string => put(root, rel, 'x'.repeat(4096), days * DAY);

  test('old Turborepo cache entries go wherever the repo is', () => {
    const root = mkdtempSync(join(tmpdir(), 'turbo-'));
    const old = putAged(root, 'workspace/platform/.turbo/cache/abc.tar.zst', 5);
    const fresh = putAged(root, 'workspace/platform/.turbo/cache/def.tar.zst', 1);
    const copy = putAged(root, 'home/r3/w1/.turbo/cache/ghi.tar.zst', 4);
    putAged(root, 'workspace/platform/node_modules/pkg/.turbo/cache/zzz.tar.zst', 9); // a package's own: not ours
    putAged(root, 'workspace/platform/.turbo/daemon/log.txt', 9); // only the cache
    expect(janitor.turboEntries(root, now).sort()).toEqual([old, copy].sort());
    expect(janitor.turboEntries(root, now, 0)).toContain(fresh); // storage filling: every entry
    const [gone, freed] = janitor.clear(janitor.turboEntries(root, now), false);
    expect(gone).toHaveLength(2);
    expect(freed).toBeGreaterThan(0);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
  });

  test('old Claude and Codex sessions go, and nothing else there', () => {
    const root = mkdtempSync(join(tmpdir(), 'talk-'));
    const claude = putAged(root, 'home/.claude/projects/-workspace/old.jsonl', 40);
    const codex = putAged(root, 'home/.codex/sessions/2026/10/01/rollout.jsonl', 40);
    const recent = putAged(root, 'home/.claude/projects/-workspace/new.jsonl', 3);
    putAged(root, 'home/.claude/settings.json', 90); // not a session
    expect(janitor.oldTranscripts(root, now).sort()).toEqual([claude, codex].sort());
    expect(janitor.oldTranscripts(root, now, janitor.TRANSCRIPT_FULL_DAYS)).not.toContain(recent);
  });
});

describe('idle worktrees', () => {
  async function idle(o: { rc?: number; out?: string | ((now: number) => string) }): Promise<string[]> {
    const fake = fakeHost();
    const root = mkdtempSync(join(tmpdir(), 'wt-'));
    const now = Date.now() / 1000;
    for (const wt of ['done', 'recent', 'live', 'orphan', 'orphan-new', 'delegated', 'delegated-now']) {
      write(join(root, 'workspace/worktrees/app', wt, '.git'), '');
    }
    write(join(root, 'workspace/worktrees/review-6148/.git'), ''); // made by a chat's own `git worktree add`
    for (const old of ['app/orphan', 'review-6148'])
      utimesSync(join(root, 'workspace/worktrees', old), now - 5 * DAY, now - 5 * DAY);
    const out = typeof o.out === 'function' ? o.out(now) : (o.out ?? '');
    fake.answer = () => ({ code: o.rc ?? 0, out });
    const got = await janitor.idleWorktrees(fake.host, 'c1', root, now);
    expect(fake.calls[0]?.cmd).toEqual(['docker', 'exec', '-u', 'agent', 'c1', 'agent-t3', 'worktrees']);
    return got;
  }

  test('a worktree goes once its chats are done long enough, or no chat knows it for days', async () => {
    const answer = (now: number): string => {
      const [old, fresh] = [now - 20 * 3600, now - 3600];
      const done: Record<string, number | null> = {
        done: old,
        recent: fresh,
        live: null,
        delegated: old,
        'delegated-now': fresh,
      };
      return JSON.stringify(
        Object.fromEntries(Object.entries(done).map(([wt, t]) => [`/workspace/worktrees/app/${wt}`, t])),
      );
    };
    expect((await idle({ out: answer })).sort()).toEqual([
      '/workspace/worktrees/app/delegated',
      '/workspace/worktrees/app/done',
      '/workspace/worktrees/app/orphan',
      '/workspace/worktrees/review-6148',
    ]);
  });

  test('an agent that cannot say keeps every worktree', async () => {
    expect(await idle({ out: 'null' })).toEqual([]); // no T3 database yet
    expect(await idle({ rc: 1, out: '{}' })).toEqual([]);
    expect(await idle({ out: 'Traceback ...' })).toEqual([]);
    expect(await idle({ out: '{"/workspace/worktrees/app/done": "yesterday"}' })).toEqual([]);
    expect(await idle({ out: '[]' })).toEqual([]);
    expect(await idle({ rc: 1, out: 'TimeoutExpired: docker exec took over 120 s' })).toEqual([]);
  });
});

test('each mounted disk is trimmed once', async () => {
  const fake = fakeHost();
  fake.answer = () => ({ code: 0, out: '/p/sara: 3 GiB trimmed' });
  const base = fake.cfg.agents[0];
  if (!base) throw new Error('no agent');
  const agents = ['/p/sara', '/p/sara', '/p/omar', ''].map((u, i) => ({ ...base, id: `a${i}`, storage_unit: u }));
  expect(await janitor.trim(fake.host, { agents }, false, (p) => p === '/p/sara')).toEqual(['/p/sara: 3 GiB trimmed']);
  expect(fake.calls.map((c) => c.cmd)).toEqual([['fstrim', '-v', '/p/sara']]);
});

test("the cleanup reports on the hub's event feed in the same shape", async () => {
  const { host } = fakeHost();
  const result = await janitor.janitor(host, false, {
    tidy: async () => {
      await Promise.resolve();
      return { lines: ['sara: removed 2 worktrees'], freed: 2 * 10 ** 9, items: [] };
    },
    trim: async () => {
      await Promise.resolve();
      return ['/p/sara: 1 GiB trimmed'];
    },
    leftovers: async () => {
      await Promise.resolve();
      return [];
    },
  });
  expect(result.freed).toBe(4 * 10 ** 9);
  const lines = readFileSync(join(host.paths.watch, 'events.jsonl'), 'utf8').trim().split('\n');
  const line = JSON.parse(lines.at(-1) ?? '{}') as Record<string, unknown>;
  expect(Object.keys(line).sort()).toEqual(['at', 'detail', 'kind', 'ok', 'title']);
  expect(line).toMatchObject({
    kind: 'cleanup',
    ok: true,
    title: 'Cleanup freed 4.0 GB',
    detail: 'sara: removed 2 worktrees · sara: removed 2 worktrees · /p/sara: 1 GiB trimmed',
  });
  expect(Math.abs((line['at'] as number) - Date.now() / 1000)).toBeLessThan(60);
});

test('only scratch projects left alone lose their rebuildable folders', () => {
  const root = mkdtempSync(join(tmpdir(), 'scratch-'));
  const now = Date.now() / 1000;
  for (const [project, when] of [
    ['old-work', now - 10 * DAY],
    ['weekly', now - 3 * DAY],
    ['new-work', now],
  ] as const) {
    for (const sub of ['app/node_modules/x', 'venv/lib', '.venv-kokoro/lib', 'src', 'notes/venv'])
      mkdirSync(join(root, 'home', project, sub), { recursive: true });
    write(join(root, 'home', project, 'app/node_modules/x/big.js'), 'x'.repeat(5000));
    for (const env of ['venv', '.venv-kokoro'])
      write(join(root, 'home', project, env, 'pyvenv.cfg'), 'home = /usr/bin'); // any name
    write(join(root, 'home', project, 'notes/venv/how-we-set-it-up.md'), 'x'); // just a folder named venv
    write(join(root, 'home', project, 'src/main.py'), 'print(1)');
    const touch = (dir: string): void => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) touch(p);
        utimesSync(p, when, when);
      }
    };
    touch(join(root, 'home', project));
    utimesSync(join(root, 'home', project), when, when);
  }
  mkdirSync(join(root, 'home/.cache/node_modules'), { recursive: true }); // tool folders are not scratch projects
  const built = ['app/node_modules', 'venv', '.venv-kokoro'];
  const [dry, size] = janitor.clearBuilds(root, janitor.SCRATCH_DAYS, true);
  const [full] = janitor.clearBuilds(root, janitor.SCRATCH_FULL_DAYS, true);
  const rel = (ps: string[]): string[] => ps.map((p) => relative(root, p)).sort();
  expect(rel(dry)).toEqual(built.map((b) => `home/old-work/${b}`).sort());
  // storage filling up: the weekly project's go too
  expect(rel(full)).toEqual(['old-work', 'weekly'].flatMap((p) => built.map((b) => `home/${p}/${b}`)).sort());
  expect(size).toBeGreaterThan(0);
  expect(existsSync(join(root, 'home/old-work/venv'))).toBe(true);
  janitor.clearBuilds(root);
  expect(existsSync(join(root, 'home/old-work/.venv-kokoro'))).toBe(false);
  expect(existsSync(join(root, 'home/old-work/notes/venv/how-we-set-it-up.md'))).toBe(true);
  expect(existsSync(join(root, 'home/old-work/src/main.py'))).toBe(true);
  expect(existsSync(join(root, 'home/weekly/.venv-kokoro'))).toBe(true);
  expect(existsSync(join(root, 'home/new-work/venv'))).toBe(true);
});

test('old unused Docker volumes go; new and unreadable ones stay', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'vol-'));
  const removed = join(tmp, 'removed');
  const iso = (s: number): string => new Date(s * 1000).toISOString().replace(/\.\d+Z$/, 'Z');
  const [old, fresh] = [iso(Date.now() / 1000 - 5 * DAY), iso(Date.now() / 1000)];
  writeFileSync(
    join(tmp, 'docker'),
    '#!/bin/sh\ncase "$1 $2" in\n' +
      '  "volume ls") printf "old_db\\nnew_db\\nodd_db\\n" ;;\n' +
      `  "volume inspect") case "$5" in old_db) echo ${old} ;; new_db) echo ${fresh} ;; *) exit 1 ;; esac ;;\n` +
      `  "volume rm") echo "$3" >> ${removed} ;;\n` +
      'esac\n',
  );
  chmodSync(join(tmp, 'docker'), 0o755);
  const out = Bun.spawnSync(['sh', '-c', janitor.DOCKER_PRUNE], {
    env: { ...process.env, PATH: `${tmp}:${process.env['PATH'] ?? ''}` },
  });
  expect(out.exitCode).toBe(0);
  expect(readFileSync(removed, 'utf8').split(/\s+/).filter(Boolean)).toEqual(['old_db']);
  expect(out.stdout.toString()).toContain('removed 1 unused volumes older than a day');
});

// The agent image's script the janitor feeds (stays a shell script); its tests came with the host's.
const REMOVE_WORKTREES = join(import.meta.dir, '..', '..', '..', 'image', 'agent-worktree-remove');
const hasGit = Bun.which('git') !== null && existsSync(REMOVE_WORKTREES);

describe.skipIf(!hasGit)('worktree notice (image/agent-worktree-remove)', () => {
  const ident = { GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@x', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@x' };
  function git(args: string[], cwd: string, date?: string): string {
    const env = { ...process.env, ...ident, ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}) };
    const p = Bun.spawnSync(['git', ...args], { cwd, env });
    if (p.exitCode !== 0) throw new Error(p.stderr.toString());
    return p.stdout.toString();
  }
  function remove(input: string, env: Record<string, string>): string {
    const p = Bun.spawnSync(['bash', REMOVE_WORKTREES], {
      stdin: Buffer.from(input),
      env: { ...process.env, ...ident, DRY: '', ...env },
    });
    if (p.exitCode !== 0) throw new Error(p.stderr.toString());
    return p.stdout.toString();
  }

  test('unsaved work is kept until the notice ends, then saved and removed', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'wtn-'));
    const old = Date.now() / 1000 - 10 * DAY;
    const date = `${Math.floor(old)} +0000`;
    const repo = join(tmp, 'repo');
    git(['init', '-q', '--bare', join(tmp, 'origin.git')], tmp);
    git(['clone', '-q', join(tmp, 'origin.git'), repo], tmp);
    git(['commit', '-q', '--allow-empty', '-m', 'base'], repo, date);
    git(['push', '-q', 'origin', 'HEAD'], repo, date);
    const trees: Record<string, string> = {};
    for (const name of ['clean', 'stale', 'fresh', 'unborn']) {
      trees[name] = join(tmp, 'wt', name);
      git(['worktree', 'add', '-q', '-b', name, trees[name]], repo, date);
    }
    git(['symbolic-ref', 'HEAD', 'refs/heads/never-made'], trees['unborn'] ?? '', date); // no commit checked out
    for (const [name, when] of [
      ['stale', old],
      ['fresh', Date.now() / 1000],
    ] as const) {
      const path = join(trees[name] ?? '', 'notes.txt');
      writeFileSync(path, name);
      utimesSync(path, when, when);
    }
    const out = remove(
      Object.values(trees)
        .map((t) => `${t}\n`)
        .join(''),
      { NOTICE_DAYS: '7' },
    );
    for (const gone of ['clean', 'stale', 'unborn']) expect(existsSync(trees[gone] ?? '')).toBe(false);
    expect(out).toContain('unborn (no commit)');
    expect(existsSync(trees['fresh'] ?? '')).toBe(true);
    expect(out).toContain('fresh (1 uncommitted; removed ');
    const ref = `refs/agentlab/removed/${(trees['stale'] ?? '').replaceAll('/', '-')}`;
    expect(out).toContain(`saved as ${ref}`);
    expect(git(['show', `${ref}:notes.txt`], repo)).toBe('stale');
  });

  test('a worktree its repository forgot has its files saved, then goes, only under the worktrees folder', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'wtn-'));
    const repo = join(tmp, 'repo');
    git(['init', '-q', repo], tmp);
    writeFileSync(join(repo, '.gitignore'), 'build/\nnode_modules/\n');
    git(['add', '.gitignore'], repo);
    git(['commit', '-q', '-m', 'base'], repo);
    const wt = join(tmp, 'wt', 'lost');
    git(['worktree', 'add', '-q', '--detach', wt], repo);
    rmSync(join(repo, '.git/worktrees/lost'), { recursive: true }); // the repository forgets it
    write(join(wt, 'notes.txt'), 'unsaved work');
    write(join(wt, 'build/out.bin'), 'rebuildable');
    write(join(wt, 'node_modules/x/i.js'), 'dependency');
    expect(remove(`${wt}\n`, {})).toContain('broken, outside'); // never deletes outside the worktrees folder
    expect(existsSync(wt)).toBe(true);
    expect(remove(`${wt}\n`, { WORKTREES: join(tmp, 'wt') })).toContain(
      'lost (broken: its files saved as refs/agentlab/removed/lost)',
    );
    expect(existsSync(wt)).toBe(false);
    const saved = git(['ls-tree', '-r', '--name-only', 'refs/agentlab/removed/lost'], repo)
      .split(/\s+/)
      .filter(Boolean);
    expect(saved.sort()).toEqual(['.gitignore', 'notes.txt']); // not what .gitignore or node_modules hold
    expect(git(['show', 'refs/agentlab/removed/lost:notes.txt'], repo)).toBe('unsaved work');
  });

  test('discard drops a worktree at once and keeps nothing', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'wtn-'));
    const repo = join(tmp, 'repo');
    git(['init', '-q', repo], tmp);
    git(['commit', '-q', '--allow-empty', '-m', 'base'], repo);
    const wt = join(tmp, 'wt', 'review');
    git(['worktree', 'add', '-q', '--detach', wt], repo);
    git(['commit', '-q', '--allow-empty', '-m', 'on no remote'], wt);
    writeFileSync(join(wt, 'scratch.txt'), 'x');
    const out = remove(`${wt}\n`, { DISCARD: '1' });
    expect(existsSync(wt)).toBe(false);
    expect(out).toContain('removed 1 worktrees:');
    expect(git(['for-each-ref', 'refs/agentlab'], repo)).toBe('');
  });
});
