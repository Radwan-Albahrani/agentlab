// Starting is the service: the server and its tunnel always run in the background, under the system's own service
// manager (systemd --user, launchd, the Task Scheduler) so they come back after a restart or a sign-in, or, on a
// Linux without a user systemd, as a process of its own session (setsid) that closing the terminal leaves running.
// Stopping takes the registration away, so a stopped instance stays stopped until it is started again.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import { Context, Data, Effect, Layer } from 'effect';
import { configDir, logFile, system } from '../../utils/paths.ts';
import { run } from '../../utils/proc.ts';
import { alive, clearRunning, current, readRunning, type Running } from '../../utils/running.ts';
import { LABEL, launchdPlist, systemdUnit, TASK, windowsTask } from './utils/units.ts';
import { errorText } from '@agentlab/platform/utils/text';

export type Kind = 'systemd' | 'launchd' | 'task' | 'detached';

export class ServiceFailed extends Data.TaggedError('ServiceFailed')<{ message: string }> {
  static of(message: string) {
    return new ServiceFailed({ message });
  }
}

// How to run this program again: the binary itself, or Bun and this script when run from the source.
export function selfCommand(): string[] {
  return existsSync(Bun.main) && /\.[cm]?[jt]s$/.test(Bun.main) ? [process.execPath, Bun.main] : [process.execPath];
}

// What the background instance must keep: a config folder set by hand.
const keptEnv = (): Record<string, string> => {
  const home = process.env['AGENTLAB_LOCAL_HOME'];
  return home ? { AGENTLAB_LOCAL_HOME: home } : {};
};

const unitFile = () =>
  join(process.env['XDG_CONFIG_HOME'] ?? join(homedir(), '.config'), 'systemd', 'user', 'agentlab-local.service');
const plistFile = () => join(homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`);

const powershell = (script: string) =>
  run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeoutMs: 60_000 });

async function userSystemd(): Promise<boolean> {
  if (system() !== 'linux') return false;
  return (await run('systemctl', ['--user', 'show-environment'], { timeoutMs: 10_000 })).code === 0;
}

// Which manager runs it here.
export async function kind(): Promise<Kind> {
  switch (system()) {
    case 'mac':
      return 'launchd';
    case 'windows':
      return 'task';
    case 'linux':
      return (await userSystemd()) ? 'systemd' : 'detached';
  }
}

export interface Started {
  kind: Kind;
  note: string; // one line about what survives what, when it is less than everything
}

function detach(): void {
  const dir = configDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const out = openSync(logFile(dir), 'a', 0o600);
  const [command = process.execPath, ...args] = selfCommand();
  // detached: its own session (setsid) on Linux and macOS, no console on Windows; nothing ties it to this terminal
  spawn(command, [...args, '--foreground'], {
    detached: true,
    windowsHide: true,
    stdio: ['ignore', out, out],
    env: process.env,
  }).unref();
}

async function start(): Promise<Started> {
  const k = await kind();
  const command = selfCommand();
  if (k === 'systemd') {
    mkdirSync(join(unitFile(), '..'), { recursive: true });
    writeFileSync(unitFile(), systemdUnit(command, keptEnv()));
    await run('systemctl', ['--user', 'daemon-reload']);
    const r = await run('systemctl', ['--user', 'enable', '--now', 'agentlab-local.service']);
    if (r.code !== 0) throw new Error(`systemd would not start it: ${r.out.slice(0, 300)}`);
    // lingering: the user's services run from boot, signed in or not
    const linger = await run('loginctl', ['enable-linger', userInfo().username]);
    return {
      kind: k,
      note:
        linger.code === 0
          ? ''
          : 'It starts when you sign in. To keep it running while you are signed out: sudo loginctl enable-linger $USER',
    };
  }
  if (k === 'launchd') {
    const plist = plistFile();
    mkdirSync(join(plist, '..'), { recursive: true });
    writeFileSync(plist, launchdPlist(command, keptEnv(), logFile()));
    const domain = `gui/${process.getuid?.() ?? 501}`;
    await run('launchctl', ['bootout', `${domain}/${LABEL}`]);
    const r = await run('launchctl', ['bootstrap', domain, plist]);
    if (r.code !== 0) throw new Error(`launchd would not start it: ${r.out.slice(0, 300)}`);
    return { kind: k, note: '' };
  }
  if (k === 'task') {
    const r = await powershell(windowsTask(command));
    if (r.code === 0) return { kind: k, note: '' };
    detach();
    return {
      kind: 'detached',
      note: `It runs until you sign out: Windows would not add its sign-in task (${r.out.slice(0, 160)})`,
    };
  }
  detach();
  return {
    kind: k,
    note: 'There is no systemd for your user here, so it runs until this computer restarts; run agentlab-local again after one.',
  };
}

// Waits for the background instance to say it is up (or why not): the first start fetches the server, so allow minutes.
async function settled(since: number, timeoutMs = 300_000): Promise<Running | undefined> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const r = readRunning();
    if (r && r.startedAt >= since && r.phase !== 'starting') return r;
    await Bun.sleep(500);
  }
  return readRunning();
}

async function kill(pid: number): Promise<void> {
  if (system() === 'windows') {
    await run('taskkill', ['/PID', String(pid), '/T', '/F']);
    return;
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    return;
  }
  for (let i = 0; i < 40 && alive(pid); i += 1) await Bun.sleep(250);
  if (alive(pid)) process.kill(pid, 'SIGKILL');
}

// Ends the running instance and takes its registration away; true when something was running.
async function stop(): Promise<boolean> {
  const was = current();
  if (existsSync(unitFile())) {
    await run('systemctl', ['--user', 'disable', '--now', 'agentlab-local.service']);
    rmSync(unitFile(), { force: true });
    await run('systemctl', ['--user', 'daemon-reload']);
  }
  if (system() === 'mac' && existsSync(plistFile())) {
    await run('launchctl', ['bootout', `gui/${process.getuid?.() ?? 501}/${LABEL}`]);
    rmSync(plistFile(), { force: true });
  }
  if (system() === 'windows') {
    await powershell(
      `Stop-ScheduledTask -TaskName '${TASK}' -ErrorAction SilentlyContinue; Unregister-ScheduledTask -TaskName '${TASK}' -Confirm:$false -ErrorAction SilentlyContinue`,
    );
  }
  const still = current();
  if (still) await kill(still.pid);
  if (still) clearRunning(configDir(), still.pid);
  return Boolean(was);
}

export interface Services {
  start(): Effect.Effect<Started, ServiceFailed>;
  settled(since: number): Effect.Effect<Running | undefined>;
  stop(): Effect.Effect<boolean>;
}

export class Service extends Context.Service<Service, Services>()('local/Service') {}

export const ServiceLive = Layer.succeed(Service, {
  start: () => Effect.tryPromise({ try: start, catch: (e) => ServiceFailed.of(errorText(e)) }),
  settled: (since) => Effect.promise(() => settled(since)),
  stop: () => Effect.promise(stop),
});
