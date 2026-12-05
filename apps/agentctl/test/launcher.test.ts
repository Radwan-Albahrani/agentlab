// The launcher (cli/agentctl): valid sh, handed over to by Python, and a release built for HEAD.
import { describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// self-contained (no workspace packages), so it runs in any checkout
const REPO = resolve(import.meta.dir, '..', '..', '..');

const LAUNCHER = join(REPO, 'cli', 'agentctl');
const IN_GIT = Bun.spawnSync(['git', '-C', REPO, 'rev-parse', 'HEAD']).exitCode === 0;

function run(cmd: string[], env: Record<string, string> = {}): { code: number; out: string } {
  const p = Bun.spawnSync(cmd, { env: { ...process.env, ...env }, stdout: 'pipe', stderr: 'pipe' });
  return { code: p.exitCode, out: p.stdout.toString() + p.stderr.toString() };
}

describe('Launcher', () => {
  test('it is valid sh for sh, dash and bash', () => {
    for (const shell of ['sh', 'dash', 'bash'].filter((s) => Bun.which(s))) {
      expect(run([shell, '-n', LAUNCHER]).code).toBe(0);
    }
  });

  test.skipIf(!Bun.which('python3'))('run with python3 (the last Python update) it carries on in sh', () => {
    const { code, out } = run(['python3', LAUNCHER, '--help'], { AGENTLAB_DEV: '1' });
    expect(code).toBe(0);
    expect(out).toStartWith('usage: agentctl');
  });

  test('in development it runs the checkout with the Bun on PATH', () => {
    const { code, out } = run([LAUNCHER, '--help'], { AGENTLAB_DEV: '1' });
    expect(code).toBe(0);
    expect(out).toStartWith('usage: agentctl');
  });

  test.skipIf(!IN_GIT || process.getuid?.() !== 0)(
    'it builds the release for HEAD once, and another one for an accepted overlay',
    () => {
      const d = mkdtempSync(join(tmpdir(), 'agentctl-launcher-'));
      try {
        mkdirSync(`${d}/bun/1.4.5`, { recursive: true });
        symlinkSync(process.execPath, `${d}/bun/1.4.5/bun`);
        symlinkSync('1.4.5', `${d}/bun/current`);
        writeFileSync(`${d}/cluster.toml`, `[cluster]\nname = "t"\ndata = "${d}/data"\n`);
        const env = {
          AGENTLAB_RELEASES: `${d}/rel`,
          AGENTLAB_BUN_ROOT: `${d}/bun`,
          AGENTLAB_CONFIG: `${d}/cluster.toml`,
        };
        const head = run(['git', '-C', REPO, 'rev-parse', 'HEAD']).out.trim();
        expect(run([LAUNCHER, '--help'], env).code).toBe(0);
        expect(readlinkSync(`${d}/rel/current`)).toBe(`${head}-none`);
        expect(existsSync(`${d}/rel/${head}-none/.built`)).toBe(true);
        const lock = run(['sh', '-c', `git -C ${REPO} show HEAD:bun.lock | sha256sum | cut -c1-64`]).out.trim();
        mkdirSync(`${d}/data/state/deps/overlay`, { recursive: true });
        writeFileSync(`${d}/data/state/deps/overlay/overlay.json`, `{"baseLock": "${lock}", "npm": {}}\n`);
        expect(run([LAUNCHER, '--help'], env).code).toBe(0);
        expect(readlinkSync(`${d}/rel/current`)).toMatch(new RegExp(`^${head}-[0-9a-f]{12}$`));
        // an overlay made against another lock is stale: HEAD's release as it is
        writeFileSync(`${d}/data/state/deps/overlay/overlay.json`, '{"baseLock": "0000", "npm": {}}\n');
        expect(run([LAUNCHER, '--help'], env).code).toBe(0);
        expect(readlinkSync(`${d}/rel/current`)).toBe(`${head}-none`);
      } finally {
        rmSync(d, { recursive: true, force: true });
      }
    },
    60_000,
  );

  test.skipIf(!IN_GIT || process.getuid?.() !== 0)(
    'switching back to an old release keeps it, the two used before it and the last good one, and nothing through the current link',
    () => {
      const d = mkdtempSync(join(tmpdir(), 'agentctl-launcher-'));
      try {
        mkdirSync(`${d}/bun/1.4.5`, { recursive: true });
        symlinkSync(process.execPath, `${d}/bun/1.4.5/bun`);
        symlinkSync('1.4.5', `${d}/bun/current`);
        writeFileSync(`${d}/cluster.toml`, `[cluster]\nname = "t"\ndata = "${d}/data"\n`);
        const env = {
          AGENTLAB_RELEASES: `${d}/rel`,
          AGENTLAB_BUN_ROOT: `${d}/bun`,
          AGENTLAB_CONFIG: `${d}/cluster.toml`,
        };
        const head = run(['git', '-C', REPO, 'rev-parse', 'HEAD']).out.trim();
        expect(run([LAUNCHER, '--help'], env).code).toBe(0);
        utimesSync(`${d}/rel/${head}-none`, 1000, 1000);
        for (const [i, other] of ['a-none', 'b-none', 'c-none', 'stale.tmp'].entries()) {
          mkdirSync(`${d}/rel/${other}`);
          writeFileSync(`${d}/rel/${other}/.built`, '');
          utimesSync(`${d}/rel/${other}`, 2000 + i, 2000 + i);
        }
        symlinkSync('a-none', `${d}/rel/good`); // the last good release stays however old
        rmSync(`${d}/rel/current`);
        symlinkSync('c-none', `${d}/rel/current`);
        const again = run([LAUNCHER, '--help'], env);
        expect(again.out).toStartWith('usage: agentctl');
        expect(readlinkSync(`${d}/rel/current`)).toBe(`${head}-none`);
        expect(existsSync(`${d}/rel/${head}-none/apps/agentctl/src/main.ts`)).toBe(true);
        expect(readdirSync(`${d}/rel`).sort()).toEqual(
          ['.lock', `${head}-none`, 'a-none', 'b-none', 'c-none', 'current', 'good'].sort(),
        );
      } finally {
        rmSync(d, { recursive: true, force: true });
      }
    },
    60_000,
  );

  test.skipIf(!IN_GIT || process.getuid?.() !== 0)(
    'a release an update rolled back is not built again: the last good one runs, told it is held',
    () => {
      const d = mkdtempSync(join(tmpdir(), 'agentctl-launcher-'));
      try {
        mkdirSync(`${d}/bun/1.4.5`, { recursive: true });
        symlinkSync(process.execPath, `${d}/bun/1.4.5/bun`);
        symlinkSync('1.4.5', `${d}/bun/current`);
        writeFileSync(`${d}/cluster.toml`, `[cluster]\nname = "t"\ndata = "${d}/data"\n`);
        const env = {
          AGENTLAB_RELEASES: `${d}/rel`,
          AGENTLAB_BUN_ROOT: `${d}/bun`,
          AGENTLAB_CONFIG: `${d}/cluster.toml`,
        };
        const head = run(['git', '-C', REPO, 'rev-parse', 'HEAD']).out.trim();
        expect(run([LAUNCHER, '--help'], env).code).toBe(0);
        expect(run(['mv', `${d}/rel/${head}-none`, `${d}/rel/good-none`]).code).toBe(0);
        rmSync(`${d}/rel/current`);
        symlinkSync('good-none', `${d}/rel/current`);
        writeFileSync(`${d}/rel/held`, `${head}-none\n`);
        const held = run([LAUNCHER, '--help'], env);
        expect(held.out).toStartWith('usage: agentctl');
        expect(readlinkSync(`${d}/rel/current`)).toBe('good-none');
        expect(existsSync(`${d}/rel/${head}-none`)).toBe(false);
      } finally {
        rmSync(d, { recursive: true, force: true });
      }
    },
    60_000,
  );
});
