// Starting each build's process with the same inputs: services until they answer, commands to their exit.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

// A port nothing listens on right now (the service binds it a moment later).
export function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once('error', fail);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => {
        done(port);
      });
    });
  });
}

// A fresh folder for one case's files, removed by the returned function.
export function workdir(prefix = 'parity-'): { dir: string; remove: () => void } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return {
    dir,
    remove: () => {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

// Writes a fixture file, its folders made as needed; a secret is given mode 0o600.
export function put(path: string, content: string | object, mode = 0o644): string {
  mkdirSync(dirname(path), { recursive: true });
  const text = typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`;
  writeFileSync(path, text, { mode });
  return path;
}

// What every process starts with: nothing of the caller's environment but where programs are, and a HOME of its own
// (fresh and empty unless the case gives one), so one build never reads what the other wrote there.
function baseEnv(extra: Record<string, string> | undefined, home: string): Record<string, string> {
  return {
    PATH: process.env['PATH'] ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: home,
    LANG: 'C.UTF-8',
    TZ: 'UTC',
    PYTHONDONTWRITEBYTECODE: '1',
    PYTHONUNBUFFERED: '1',
    ...extra,
  };
}

export type Ready = { url: string } | { socket: string } | { log: RegExp };

export interface ServiceSpec {
  name: string; // in failures and logs, e.g. "python gate"
  cmd: string[];
  cwd?: string;
  env?: Record<string, string>;
  ready: Ready;
  timeoutMs?: number; // to become ready (default 20 s)
}

export interface Service {
  name: string;
  pid: number;
  logs(): string;
  exited: Promise<number>;
  stop(): Promise<void>;
}

async function collect(stream: ReadableStream<Uint8Array>, into: string[]): Promise<void> {
  const decoder = new TextDecoder();
  for await (const chunk of stream) into.push(decoder.decode(chunk, { stream: true }));
}

async function answers(ready: Ready, logs: () => string): Promise<boolean> {
  if ('log' in ready) return ready.log.test(logs());
  if ('socket' in ready) return Bun.file(ready.socket).exists();
  try {
    await fetch(ready.url, { redirect: 'manual', signal: AbortSignal.timeout(1000) });
    return true;
  } catch {
    return false;
  }
}

// The HOME a process gets: the case's, or a fresh one removed when the process is done.
function homeFor(env: Record<string, string> | undefined): { home: string; remove: () => void } {
  const given = env?.['HOME'];
  if (given) return { home: given, remove: () => {} };
  const w = workdir('parity-home-');
  return { home: w.dir, remove: w.remove };
}

export async function startService(spec: ServiceSpec): Promise<Service> {
  const home = homeFor(spec.env);
  const proc = Bun.spawn(spec.cmd, {
    cwd: spec.cwd ?? process.cwd(),
    env: baseEnv(spec.env, home.home),
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const out: string[] = [];
  const reading = Promise.all([collect(proc.stdout, out), collect(proc.stderr, out)]).finally(home.remove);
  const logs = (): string => out.join('');
  const exited = proc.exited;
  const running = (): boolean => proc.exitCode === null && proc.signalCode === null;
  const stop = async (): Promise<void> => {
    if (running()) {
      proc.kill('SIGTERM');
      const quit = await Promise.race([exited.then(() => true), Bun.sleep(3000).then(() => false)]);
      if (!quit) proc.kill('SIGKILL');
    }
    await exited;
    await reading;
  };
  const deadline = Date.now() + (spec.timeoutMs ?? 20_000);
  while (!(await answers(spec.ready, logs))) {
    if (!running()) {
      await reading;
      throw new Error(`${spec.name} exited with ${await exited} before it was ready:\n${logs()}`);
    }
    if (Date.now() > deadline) {
      await stop();
      throw new Error(`${spec.name} was not ready in time:\n${logs()}`);
    }
    await Bun.sleep(50);
  }
  return { name: spec.name, pid: proc.pid, logs, exited, stop };
}

export interface CommandSpec {
  cmd: string[];
  cwd?: string;
  env?: Record<string, string>;
  stdin?: string;
  timeoutMs?: number; // default 60 s; a command still running then fails the case (two hangs are not "the same")
}

export interface CommandResult {
  exit: number;
  stdout: string;
  stderr: string;
  json: unknown; // stdout parsed, or undefined when it is not JSON
}

export async function runCommand(spec: CommandSpec): Promise<CommandResult> {
  const home = homeFor(spec.env);
  const timeoutMs = spec.timeoutMs ?? 60_000;
  const proc = Bun.spawn(spec.cmd, {
    cwd: spec.cwd ?? process.cwd(),
    env: baseEnv(spec.env, home.home),
    stdin: spec.stdin === undefined ? 'ignore' : new TextEncoder().encode(spec.stdin),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const killed = { timedOut: false };
  const timer = setTimeout(() => {
    killed.timedOut = true;
    proc.kill('SIGKILL');
  }, timeoutMs);
  const [stdout, stderr, exit] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]).finally(() => {
    clearTimeout(timer);
    home.remove();
  });
  if (killed.timedOut) {
    throw new Error(`${spec.cmd.join(' ')} was still running after ${timeoutMs} ms:\n${stdout}${stderr}`);
  }
  let json: unknown;
  try {
    json = JSON.parse(stdout);
  } catch {
    json = undefined;
  }
  return { exit, stdout, stderr, json };
}

// Both services of a pair, stopped together.
export interface Pair {
  python: Service;
  ts: Service;
  stop(): Promise<void>;
}

export async function startPair(python: ServiceSpec, ts: ServiceSpec): Promise<Pair> {
  const [p, t] = await Promise.allSettled([startService(python), startService(ts)]);
  if (p.status === 'rejected' || t.status === 'rejected') {
    await Promise.all([p, t].map((r) => (r.status === 'fulfilled' ? r.value.stop() : Promise.resolve())));
    const reasons = [p, t].flatMap((r) =>
      r.status === 'rejected' ? [r.reason instanceof Error ? r.reason.message : String(r.reason)] : [],
    );
    throw new Error(reasons.join('\n'));
  }
  return {
    python: p.value,
    ts: t.value,
    stop: async () => {
      await Promise.all([p.value.stop(), t.value.stop()]);
    },
  };
}
