// Running other programs: the tunnels' CLIs, the system's service manager and its browser opener.
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { system } from './paths.ts';

// Where a CLI is: on PATH, or where its installer puts it when that is not on PATH.
export function which(name: string, also: string[] = []): string | undefined {
  return Bun.which(name) ?? also.find((p) => existsSync(p));
}

export interface Ran {
  code: number;
  out: string; // stdout and stderr together
}

export async function run(
  command: string,
  args: string[],
  opts: { env?: Record<string, string>; timeoutMs?: number } = {},
): Promise<Ran> {
  try {
    const proc = Bun.spawn([command, ...args], {
      env: { ...process.env, ...opts.env },
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: opts.timeoutMs ?? 30_000,
    });
    const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    return { code: await proc.exited, out: `${out}${err}`.trim() };
  } catch (error) {
    return { code: 127, out: error instanceof Error ? error.message : String(error) };
  }
}

// A long-running child whose output is read line by line (both streams); it ends when this process does.
export function follow(
  command: string,
  args: string[],
  onLine: (line: string) => void,
  env: Record<string, string> = {},
): ChildProcess {
  const child = spawn(command, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  for (const stream of [child.stdout, child.stderr]) {
    let rest = '';
    stream.on('data', (chunk: Buffer) => {
      const lines = (rest + chunk.toString()).split(/\r?\n/);
      rest = lines.pop() ?? '';
      for (const line of lines) if (line.trim()) onLine(line);
    });
  }
  return child;
}

export function stopChild(child: ChildProcess, graceMs = 3000): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const force = setTimeout(() => child.kill('SIGKILL'), graceMs);
    child.once('exit', () => {
      clearTimeout(force);
      resolve();
    });
    child.kill('SIGTERM');
  });
}

// The person's browser; false when there is none to open (a server with no desktop), so the caller shows the link.
export async function openBrowser(url: string): Promise<boolean> {
  const os = system();
  if (os === 'linux' && !process.env['DISPLAY'] && !process.env['WAYLAND_DISPLAY']) return false;
  const [command, args] =
    os === 'mac'
      ? ['open', [url]]
      : os === 'windows'
        ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
        : ['xdg-open', [url]];
  return (await run(command, args, { timeoutMs: 10_000 })).code === 0;
}
