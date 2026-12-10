// The base image's launcher (tests/test_launcher.py): its agent key, status.json for the hub, the run copy and its
// install, the version from .git.
import { spawn, type ChildProcess } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, expect, test } from 'bun:test';
import type { RunnerStatus } from '@agentlab/platform/companion';
import { Launcher, sha256, type Paths } from '#backend/docker/companion-launcher.ts';

let root = '';
let paths: Paths;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'launcher-'));
  for (const d of ['app', 'data', 'files', 'secrets', 'modules']) mkdirSync(join(root, d));
  writeFileSync(join(root, 'app', 'package.json'), '{}');
  paths = {
    app: join(root, 'app'),
    data: join(root, 'data'),
    secrets: join(root, 'secrets'),
    own: join(root, 'files', 'helper'),
    baseLock: join(root, 'base.sha256'),
    baseModules: join(root, 'modules'),
    bun: process.execPath,
    id: 'helper',
  };
});

function secret(name: string, value: string): void {
  writeFileSync(join(root, 'secrets', name), value);
}

function status(): Required<RunnerStatus> {
  return JSON.parse(readFileSync(join(root, 'files', 'helper', 'status.json'), 'utf8')) as Required<RunnerStatus>;
}

function logText(): string {
  return readFileSync(join(root, 'files', 'helper', 'logs', 'companion.log'), 'utf8');
}

// A checkout whose bun.lock is the image's: it runs on the prebuilt node_modules.
function templateLock(): void {
  writeFileSync(join(root, 'app', 'bun.lock'), '{"lockfileVersion": 1}\n');
  writeFileSync(paths.baseLock, sha256(join(root, 'app', 'bun.lock')));
}

class Recording extends Launcher {
  started = '';
  override start(dir: string): ChildProcess {
    this.started = dir;
    return spawn(process.execPath, ['-e', 'console.log("hello")'], { stdio: ['ignore', 'pipe', 'pipe'] });
  }
}

test('without its agent key it says not configured and exits cleanly', async () => {
  secret('agent-key.txt', '  ');
  expect(await new Launcher(paths).main()).toBe(0);
  const s = status();
  expect(s.state).toBe('not configured');
  expect(s.error).toBe('not configured: missing agent-key.txt (add them on the hub, then restart)');
  expect(logText()).toContain('not configured');
});

test('with its agent key it starts the bot, whatever chat secrets its folder lacks', async () => {
  secret('agent-key.txt', 'k');
  templateLock();
  const l = new Recording(paths);
  expect(await l.main()).toBe(0);
  expect(l.started).toBe(join(root, 'data', 'run', 'unversioned'));
  expect(status().state).toBe('stopped');
  expect(logText()).toContain('hello');
});

test('a checkout still on the Python template is waited for, not run, until agentctl moves it', async () => {
  secret('agent-key.txt', 'k');
  templateLock();
  rmSync(join(root, 'app', 'package.json'));
  writeFileSync(join(root, 'app', 'requirements.txt'), 'slack_bolt\n');
  const l = new Recording(paths);
  const ran = l.main();
  await new Promise((done) => setTimeout(done, 300));
  expect(l.started).toBe('');
  expect(logText()).toContain('waiting for agentctl to move it to the TypeScript template');
  writeFileSync(join(root, 'app', 'package.json'), '{}');
  expect(await ran).toBe(0);
  expect(l.started).not.toBe('');
});

test('the bot runs from the backend entry, or from src/main.ts in a checkout the new layout has not reached', async () => {
  const entry = async (files: string[]): Promise<string> => {
    const dir = mkdtempSync(join(tmpdir(), 'launcher-entry-'));
    try {
      for (const f of files) {
        mkdirSync(join(dir, f, '..'), { recursive: true });
        writeFileSync(join(dir, f), 'console.log(process.argv[1]);');
      }
      const proc = new Launcher(paths).start(dir);
      let out = '';
      proc.stdout?.on('data', (chunk: Buffer) => (out += chunk.toString()));
      await new Promise((done) => proc.on('close', done));
      return out.trim().slice(dir.length + 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  expect(await entry(['src/main.ts'])).toBe('src/main.ts');
  expect(await entry(['src/main.ts', 'apps/backend/src/entry/companion.ts'])).toBe(
    'apps/backend/src/entry/companion.ts',
  );
});

test("the version is the checkout's commit", () => {
  const git = join(root, 'app', '.git');
  mkdirSync(join(git, 'refs', 'heads'), { recursive: true });
  writeFileSync(join(git, 'HEAD'), 'ref: refs/heads/main\n');
  const l = new Launcher(paths);
  expect(l.version()).toBe('');
  writeFileSync(join(git, 'packed-refs'), '# pack-refs\n0123456789abcdef0123 refs/heads/main\n');
  expect(l.version()).toBe('0123456789ab');
  writeFileSync(join(git, 'refs', 'heads', 'main'), 'fedcba9876543210fedc\n');
  expect(l.version()).toBe('fedcba987654');
});

test("the template's lock runs on the image's node_modules, from a copy without .git", () => {
  templateLock();
  mkdirSync(join(root, 'app', '.git'));
  writeFileSync(join(root, 'app', 'main.ts'), '');
  mkdirSync(join(root, 'app', 'packages', 'files'), { recursive: true });
  mkdirSync(join(root, 'modules', 'zod'));
  mkdirSync(join(root, 'modules', '@agentlab', 'files'), { recursive: true });
  const l = new Launcher(paths);
  l.status.version = 'abc';
  const dir = l.prepare();
  expect(dir).toBe(join(root, 'data', 'run', 'abc'));
  expect(readlinkSync(join(dir, 'node_modules', 'zod'))).toBe(join(root, 'modules', 'zod'));
  // the checkout's own packages, never the image's copies of them
  expect(realpathSync(join(dir, 'node_modules', '@agentlab', 'files'))).toBe(join(dir, 'packages', 'files'));
  expect(existsSync(join(dir, '.git'))).toBe(false);
  expect(existsSync(join(dir, 'main.ts'))).toBe(true);
});

test('a failed install is an error, not a hot loop', async () => {
  writeFileSync(join(root, 'app', 'package.json'), '{"dependencies": {"surely-not-a-real-package-xyz": "0.0.1"}}');
  writeFileSync(join(root, 'app', 'bun.lock'), 'not a lock');
  writeFileSync(paths.baseLock, 'something else');
  for (const name of new Launcher(paths).required()) secret(name, 'x');
  const l = new Launcher({ ...paths, bun: '/bin/false' });
  expect(await l.main()).toBe(1);
  expect(status().state).toBe('failed');
  expect(status().error).toContain('bun install');
});

test('the Python virtualenv is removed after a good start', () => {
  mkdirSync(join(root, 'data', 'venv', 'bin'), { recursive: true });
  new Launcher(paths).dropVenv();
  expect(existsSync(join(root, 'data', 'venv'))).toBe(false);
});

test('status.json has the keys the contract names', async () => {
  await new Launcher(paths).main();
  const s = status();
  const keys: (keyof RunnerStatus)[] = ['name', 'state', 'since', 'heartbeat', 'version', 'error', 'updated'];
  expect(Object.keys(s).sort()).toEqual([...keys].sort());
  expect(['installing', 'starting', 'not configured', 'running', 'failed', 'stopped']).toContain(s.state);
});
