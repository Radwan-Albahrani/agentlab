// The base image's launcher (tests/test_launcher.py): secrets per app, status.json for the hub, the run copy and its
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
import type { RunnerStatus } from '@agentlab/companion-store';
import { Launcher, sha256, type Paths } from '../launcher/launcher.ts';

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
    apps: ['slack'],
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
  started: Record<string, string | undefined> = {};
  override start(dir: string, ready: string[], waiting: string[]): ChildProcess {
    this.started = { dir, COMPANION_APPS: ready.join(','), COMPANION_NEEDS_SETUP: waiting.join(',') };
    return spawn(process.execPath, ['-e', 'console.log("hello")'], { stdio: ['ignore', 'pipe', 'pipe'] });
  }
}

test('without Slack secrets it says not configured and exits cleanly', async () => {
  secret('owner.txt', 'U1');
  secret('bot-token.txt', '  ');
  expect(await new Launcher(paths).main()).toBe(0);
  const s = status();
  expect(s.state).toBe('not configured');
  expect(s.error).toContain('bot-token.txt');
  expect(s.error).toContain('app-token.txt');
  expect(s.error).not.toContain('owner.txt');
  expect(logText()).toContain('not configured');
});

test('Telegram needs no app token', async () => {
  paths.apps = ['telegram'];
  secret('telegram-owner.txt', '123456789');
  secret('telegram-bot-token.txt', '123456:ABC-example');
  const l = new Launcher(paths);
  expect(l.missingSecrets()).toEqual(['agent-key.txt']);
  expect(await l.main()).toBe(0);
  const s = status();
  expect(s.state).toBe('not configured');
  expect(s.error.endsWith('missing agent-key.txt (add them on the hub, then restart)')).toBe(true);
  secret('agent-key.txt', 'k');
  expect(l.missingSecrets()).toEqual([]);
  expect(new Launcher({ ...paths, apps: ['telegram', 'slack'] }).missingSecrets()).toEqual([
    'owner.txt',
    'bot-token.txt',
    'app-token.txt',
  ]);
});

test('an app missing its secrets waits while the others start', async () => {
  paths.apps = ['slack', 'telegram'];
  for (const name of ['owner.txt', 'bot-token.txt', 'app-token.txt', 'agent-key.txt']) secret(name, 'x');
  templateLock();
  const l = new Recording(paths);
  expect(l.readyApps()).toEqual(['slack']);
  expect(await l.main()).toBe(0);
  expect(l.started['COMPANION_APPS']).toBe('slack');
  expect(l.started['COMPANION_NEEDS_SETUP']).toBe('telegram');
  const s = status();
  expect(s.state).toBe('stopped');
  expect(s.waiting).toEqual(['telegram']);
  expect(logText()).toContain('waiting for setup: telegram (missing telegram-owner.txt, telegram-bot-token.txt)');
  expect(logText()).toContain('hello');
});

test('a checkout still on the Python template is waited for, not run, until agentctl moves it', async () => {
  for (const name of ['owner.txt', 'bot-token.txt', 'app-token.txt', 'agent-key.txt']) secret(name, 'x');
  templateLock();
  rmSync(join(root, 'app', 'package.json'));
  writeFileSync(join(root, 'app', 'requirements.txt'), 'slack_bolt\n');
  const l = new Recording(paths);
  const ran = l.main();
  await new Promise((done) => setTimeout(done, 300));
  expect(l.started).toEqual({});
  expect(logText()).toContain('waiting for agentctl to move it to the TypeScript template');
  writeFileSync(join(root, 'app', 'package.json'), '{}');
  expect(await ran).toBe(0);
  expect(l.started['COMPANION_APPS']).toBe('slack');
});

test('without any ready app it is not configured as before', async () => {
  paths.apps = ['slack', 'telegram'];
  secret('owner.txt', 'U1');
  secret('agent-key.txt', 'k');
  const l = new Launcher(paths);
  expect(l.readyApps()).toEqual([]);
  expect(await l.main()).toBe(0);
  expect(status().state).toBe('not configured');
  expect(status().error).toBe(
    'not configured: missing bot-token.txt, app-token.txt, telegram-owner.txt, telegram-bot-token.txt' +
      ' (add them on the hub, then restart)',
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
  secret('owner.txt', 'U1');
  await new Launcher(paths).main();
  const s = status();
  const keys: (keyof RunnerStatus)[] = [
    'name',
    'state',
    'since',
    'heartbeat',
    'version',
    'error',
    'updated',
    'waiting',
  ];
  expect(Object.keys(s).sort()).toEqual([...keys].sort());
  expect(['installing', 'starting', 'not configured', 'running', 'failed', 'stopped']).toContain(s.state);
});
