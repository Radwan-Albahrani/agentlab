// The companion base image's launcher (bundled to /opt/companion/launcher.js; imports only node:*, so a checkout can't
// break it): waits while secrets are missing, runs the owner's read-only checkout from a copy of its own with the
// image's prebuilt node_modules when its bun.lock is the template's (else installs), and keeps status.json for the hub.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
// The registry's file imports nothing, so the bundle stays self-contained (a checkout still can't break it).
import { ADAPTERS } from '@agentlab/cluster/chat-apps';

export interface Paths {
  app: string; // the checkout, read-only
  data: string;
  secrets: string;
  own: string; // /files/<id>: status.json and logs/
  baseLock: string; // sha256 of the template's bun.lock, written at image build
  baseModules: string; // the image's node_modules for that lock
  bun: string;
  apps: string[];
  id: string;
}

const env = process.env;

export function pathsFromEnv(): Paths {
  const id = env['COMPANION_ID'] || (env['COMPANION_NAME'] || 'Companion').toLowerCase();
  const apps = (env['COMPANION_APPS'] || 'slack')
    .split(',')
    .map((a) => a.trim().toLowerCase())
    .filter(Boolean);
  return {
    app: '/app',
    data: env['COMPANION_DATA'] || '/data',
    secrets: env['COMPANION_SECRETS'] || '/secrets',
    own: join(env['COMPANION_FILES'] || '/files', id),
    baseLock: '/etc/companion/bun.lock.sha256',
    baseModules: '/opt/companion/node_modules',
    bun: process.execPath,
    apps: apps.length ? apps : ['slack'],
    id,
  };
}

// What the bot can't start without, per chat app; Slack's secrets kept their first names, other apps' carry theirs.
export const REQUIRED_BY_APP: Readonly<Record<string, readonly string[]>> = Object.fromEntries(
  ADAPTERS.map((a) => [a.id, a.secrets.required]),
);
const ERROR_WORDS = ['failed', 'error', 'traceback', 'exception'];
const LOG_MAX = 5 * 1024 * 1024;
const LOG_KEEP = 3;
const SETTLED_MS = 60_000; // running this long counts as a good start (the Python venv is removed then)
const STATUS_EVERY_MS = 10_000;

export type State = 'installing' | 'starting' | 'not configured' | 'running' | 'failed' | 'stopped';

export interface Status {
  name: string;
  state: State;
  since: number;
  heartbeat: number | null;
  version: string;
  error: string;
  waiting: string[];
  updated?: number;
}

export class Launcher {
  readonly p: Paths;
  readonly status: Status;

  constructor(p: Paths) {
    this.p = p;
    this.status = {
      name: p.id,
      state: 'starting',
      since: Date.now() / 1000,
      heartbeat: null,
      version: '',
      error: '',
      waiting: [],
    };
  }

  private logFile(): string {
    return join(this.p.own, 'logs', 'companion.log');
  }

  // A line to stdout and to logs/companion.log (rotated at 5 MB, 3 kept).
  line(text: string): void {
    process.stdout.write(`${text}\n`);
    const file = this.logFile();
    mkdirSync(join(this.p.own, 'logs'), { recursive: true });
    try {
      if (statSync(file).size > LOG_MAX) {
        for (let i = LOG_KEEP; i > 0; i--) {
          const from = i === 1 ? file : `${file}.${i - 1}`;
          if (existsSync(from)) renameSync(from, `${file}.${i}`);
        }
      }
    } catch {
      // no log yet
    }
    appendFileSync(file, `${text}\n`);
  }

  say(msg: string): void {
    const t = new Date();
    const hms = [t.getHours(), t.getMinutes(), t.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':');
    this.line(`${hms} ${msg}`);
  }

  writeStatus(changes: Partial<Status> = {}): void {
    Object.assign(this.status, changes, { updated: Date.now() / 1000 });
    try {
      const beat = JSON.parse(readFileSync(join(this.p.data, 'heartbeat.json'), 'utf8')) as { at?: number };
      this.status.heartbeat = beat.at ?? null;
    } catch {
      // no heartbeat yet
    }
    mkdirSync(this.p.own, { recursive: true });
    const tmp = join(this.p.own, 'status.json.tmp');
    writeFileSync(tmp, JSON.stringify(this.status, null, 1));
    renameSync(tmp, join(this.p.own, 'status.json'));
  }

  // The checkout's short commit, read from .git without git; '' if unreadable.
  version(): string {
    const git = join(this.p.app, '.git');
    try {
      const head = readFileSync(join(git, 'HEAD'), 'utf8').trim();
      if (!head.startsWith('ref: ')) return head.slice(0, 12);
      const ref = head.slice(5);
      try {
        return readFileSync(join(git, ref), 'utf8').trim().slice(0, 12);
      } catch {
        const packed = readFileSync(join(git, 'packed-refs'), 'utf8').split('\n');
        const line = packed.find((l) => l.trimEnd().endsWith(` ${ref}`));
        return line ? (line.split(/\s+/)[0] ?? '').slice(0, 12) : '';
      }
    } catch {
      return '';
    }
  }

  required(): string[] {
    return [...this.p.apps.flatMap((app) => REQUIRED_BY_APP[app] ?? []), 'agent-key.txt'];
  }

  isSet(name: string): boolean {
    try {
      return readFileSync(join(this.p.secrets, name), 'utf8').trim() !== '';
    } catch {
      return false;
    }
  }

  missingSecrets(): string[] {
    return this.required().filter((n) => !this.isSet(n));
  }

  // The apps whose required secrets are all set, in COMPANION_APPS' order: the bot starts on these alone.
  readyApps(): string[] {
    return this.p.apps.filter((app) => (REQUIRED_BY_APP[app] ?? []).every((n) => this.isSet(n)));
  }

  // The folder the bot runs from: a copy of the checkout per commit (the checkout itself stays read-only and
  // pristine), with node_modules linked to the image's when the lock is the template's, else installed there.
  prepare(): string {
    const version = this.status.version || 'unversioned';
    const runs = join(this.p.data, 'run');
    const dir = join(runs, version);
    mkdirSync(runs, { recursive: true });
    for (const old of readdirSync(runs)) if (old !== version) rmSync(join(runs, old), { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
    cpSync(this.p.app, dir, { recursive: true, filter: (src) => !/[/\\](\.git|node_modules)$/.test(src) });
    const lock = join(dir, 'bun.lock');
    const want = existsSync(lock) ? sha256(lock) : '';
    let base = '';
    try {
      base = readFileSync(this.p.baseLock, 'utf8').trim();
    } catch {
      // an image without a prebuilt install
    }
    if (want && want === base && existsSync(this.p.baseModules)) {
      linkModules(this.p.baseModules, dir);
      return dir;
    }
    this.say('bun.lock differs from the template: installing');
    this.writeStatus({ state: 'installing' });
    const args = want ? ['install', '--frozen-lockfile'] : ['install'];
    const r = spawnSync(this.p.bun, args, {
      cwd: dir,
      encoding: 'utf8',
      env: { ...env, BUN_INSTALL_CACHE_DIR: join(this.p.data, 'bun-cache') },
    });
    if (r.status !== 0) {
      for (const l of `${r.stdout}${r.stderr}`.trim().split('\n').slice(-30)) this.say(l);
      throw new Error("installing the checkout's dependencies failed (bun install)");
    }
    return dir;
  }

  start(dir: string, ready: string[], waiting: string[]): ChildProcess {
    return spawn(this.p.bun, ['src/main.ts'], {
      cwd: dir,
      env: { ...env, COMPANION_APPS: ready.join(','), COMPANION_NEEDS_SETUP: waiting.join(',') },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  }

  async main(): Promise<number> {
    this.writeStatus({ state: 'starting', version: this.version() });
    const missing = this.missingSecrets();
    const ready = this.readyApps();
    if (!ready.length || missing.includes('agent-key.txt')) {
      const msg = `not configured: missing ${missing.join(', ')} (add them on the hub, then restart)`;
      this.say(msg);
      this.writeStatus({ state: 'not configured', error: msg });
      return 0;
    }
    const waiting = this.p.apps.filter((a) => !ready.includes(a));
    if (waiting.length) {
      this.say(
        `waiting for setup: ${waiting.join(', ')} (missing ${missing.join(', ')}); starting on ${ready.join(', ')}`,
      );
    }
    if (!existsSync(join(this.p.app, 'package.json'))) {
      // still the Python companion's checkout: the update moving it to the TypeScript template comes next
      this.say('the checkout is the Python companion: waiting for agentctl to move it to the TypeScript template');
      const stop = (): never => process.exit(0); // PID 1: docker's stop ends the wait at once
      process.on('SIGTERM', stop);
      while (!existsSync(join(this.p.app, 'package.json'))) await new Promise((done) => setTimeout(done, 2000));
      process.off('SIGTERM', stop);
      this.writeStatus({ version: this.version() });
    }
    let dir: string;
    try {
      dir = this.prepare();
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.say(msg);
      this.writeStatus({ state: 'failed', error: msg });
      return 1;
    }
    this.say(`starting ${this.p.id} at ${this.status.version || 'an unversioned checkout'}`);
    this.writeStatus({ state: 'running', error: '', waiting });
    const proc = this.start(dir, ready, waiting);
    // PID 1 of the container: docker's stop reaches the bot only through here (its stop closes the queue's workers)
    for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, () => proc.kill(sig));
    const timer = setInterval(() => {
      this.writeStatus();
    }, STATUS_EVERY_MS);
    const settled = setTimeout(() => {
      this.dropVenv();
    }, SETTLED_MS);
    let tail: string[] = [];
    const take = (text: string): void => {
      this.line(text);
      tail = [...tail.slice(-19), text];
      if (ERROR_WORDS.some((w) => text.toLowerCase().includes(w))) this.status.error = text.slice(-500);
    };
    const lines = [proc.stdout, proc.stderr].map((s) =>
      s
        ? new Promise<void>((done) => createInterface({ input: s }).on('line', take).on('close', done))
        : Promise.resolve(),
    );
    const code = await new Promise<number>((done) => {
      proc.on('close', (c) => {
        done(c ?? 1);
      });
    });
    await Promise.all(lines);
    clearInterval(timer);
    clearTimeout(settled);
    if (code) {
      this.writeStatus({ state: 'failed', error: this.status.error || tail.slice(-5).join('\n').slice(-500) });
      this.say(`stopped with exit code ${code}`);
    } else {
      this.writeStatus({ state: 'stopped' });
    }
    return code;
  }

  // The Python companion's virtualenv, no longer used once the TypeScript bot started well.
  dropVenv(): void {
    const venv = join(this.p.data, 'venv');
    if (existsSync(venv)) {
      rmSync(venv, { recursive: true, force: true });
      this.say('removed the Python virtualenv /data/venv');
    }
  }
}

// dir/node_modules from the image's: each installed package linked, but @agentlab/* linked to the checkout's own
// packages/, which the agent may have changed (Bun follows links to their real place, so a link to the image's whole
// node_modules would run the image's copies of them).
export function linkModules(base: string, dir: string): void {
  const modules = join(dir, 'node_modules');
  mkdirSync(modules);
  for (const name of readdirSync(base)) {
    if (name !== '@agentlab') symlinkSync(join(base, name), join(modules, name));
  }
  const ours = join(dir, 'packages');
  if (!existsSync(ours)) return;
  mkdirSync(join(modules, '@agentlab'));
  for (const name of readdirSync(ours))
    symlinkSync(join('..', '..', 'packages', name), join(modules, '@agentlab', name));
}

export function sha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

if (import.meta.main) process.exit(await new Launcher(pathsFromEnv()).main());
