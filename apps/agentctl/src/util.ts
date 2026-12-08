// Shared helpers: output (--json for agents), running commands, dry runs, atomic writes; nothing prompts.
import { writeFileAtomic } from '@agentlab/files';
import { chmodSync, chownSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export { gb, sizeBytes } from '@agentlab/cluster';

export type Json = Record<string, unknown>; // a parsed JSON object of no fixed shape

// The code agentctl runs from: a release folder on the host, the checkout in development.
export const REPO = resolve(import.meta.dir, '..', '..', '..');
// The git checkout updates pull into; the launcher names it when it runs a release.
export const CHECKOUT = process.env['AGENTLAB_CHECKOUT'] ?? REPO;
export const AGENT_UID = 1000; // the agent user inside the image; host files it uses are owned by this uid
export const MAIN = resolve(import.meta.dir, 'main.ts');
// The launcher people and units run (a sh script): it picks the Bun and the release, so a re-run goes through it.
export const LAUNCHER = resolve(CHECKOUT, 'cli', 'agentctl');

// This very agentctl as a command line, on this Bun and this release: for jobs that must not change code under them.
export function self(): string[] {
  return [process.execPath, MAIN];
}
export const OK = 0;
export const FAILED = 1;
export const NEEDS = 2;

// A command or check failed in a way the user must fix; printed without a stack trace.
export class Failed extends Error {
  code: number = FAILED;
  result: Json = {}; // the --json result to report with the error
}

// Stopped before doing anything: re-run with --yes, or do the manual step in the message first.
export class Needs extends Failed {
  override code = NEEDS;
}

export class TimeoutExpired extends Error {}

export interface Change {
  change: string;
  command: string[] | null;
  done: boolean;
}

// A terminal write as it is (Output.pause when nothing draws on the terminal).
export function writeNow(write: () => void): void {
  write();
}

// With --json, messages, warnings and changes are collected and printed once as JSON at the end. quiet (steps.ts): the
// detailed messages go to `log` only, warnings still print; `pause` wraps every terminal write so a spinner never draws
// over it.
export class Output {
  json = false;
  quiet = false;
  log: string[] = [];
  pause: (write: () => void) => void = writeNow;
  warnLine: ((msg: string) => void) | null = null; // steps.ts in a terminal: a warning drawn under its step
  messages: string[] = [];
  warnings: string[] = [];
  changes: Change[] = [];
}

export const OUT = new Output();

export function say(...parts: unknown[]): void {
  const text = parts.map((p) => (typeof p === 'string' ? p : String(p))).join(' ');
  if (OUT.json) OUT.messages.push(text.trim());
  else if (OUT.quiet) OUT.log.push(text);
  else OUT.pause(() => process.stdout.write(`${text}\n`));
}

export function warn(msg: string): void {
  if (OUT.json) {
    OUT.warnings.push(msg);
    return;
  }
  if (OUT.quiet) OUT.log.push(`! ${msg}`);
  if (OUT.warnLine) OUT.warnLine(msg);
  else OUT.pause(() => process.stderr.write(`! ${msg}\n`));
}

export interface RunOptions {
  check?: boolean;
  capture?: boolean;
  timeout?: number; // seconds
  input?: string;
  env?: Record<string, string | undefined>;
  cwd?: string;
}

// (exit code, output); throws Failed on non-zero when check is set; a missing program is exit 127.
export function run(cmd: string[], opts: RunOptions = {}): [number, string] {
  const check = opts.check ?? true;
  const capture = opts.capture ?? true;
  let p: ReturnType<typeof Bun.spawnSync>;
  try {
    p = Bun.spawnSync(cmd, {
      stdin: opts.input === undefined ? (capture ? 'ignore' : 'inherit') : Buffer.from(opts.input),
      stdout: capture ? 'pipe' : 'inherit',
      stderr: capture ? 'pipe' : 'inherit',
      timeout: (opts.timeout ?? 600) * 1000,
      ...(opts.env ? { env: opts.env } : {}),
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
    });
  } catch {
    if (check) throw new Failed(`${cmd[0]} is not installed (needed for: ${cmd.join(' ')})`);
    return [127, `${cmd[0]}: not installed`];
  }
  if (p.exitedDueToTimeout) throw new TimeoutExpired(`${cmd.join(' ')} timed out`);
  const out = capture ? `${p.stdout?.toString() ?? ''}${p.stderr?.toString() ?? ''}`.trim() : '';
  const code = p.success ? 0 : p.exitCode || 1; // killed by a signal: no exit code of its own
  if (check && code) throw new Failed(`${cmd.join(' ')} failed (${code}): ${out.slice(-3000)}`);
  return [code, out];
}

// run, without blocking the process: for long commands that run side by side (image builds). Output is captured.
export async function runAsync(
  cmd: string[],
  opts: Pick<RunOptions, 'check' | 'timeout'> = {},
): Promise<[number, string]> {
  const check = opts.check ?? true;
  const timeout = (opts.timeout ?? 600) * 1000;
  let p: ReturnType<typeof Bun.spawn>;
  try {
    p = Bun.spawn(cmd, { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  } catch {
    if (check) throw new Failed(`${cmd[0]} is not installed (needed for: ${cmd.join(' ')})`);
    return [127, `${cmd[0]}: not installed`];
  }
  // our own timer: a program that handles SIGTERM (docker build) exits 1 on it, with no signal to tell a timeout by
  const timed = { out: false };
  const timer = setTimeout(() => {
    timed.out = true;
    p.kill();
  }, timeout);
  const [stdout, stderr] = await Promise.all([
    new Response(p.stdout as ReadableStream).text(),
    new Response(p.stderr as ReadableStream).text(),
  ]);
  await p.exited;
  clearTimeout(timer);
  if (timed.out) throw new TimeoutExpired(`${cmd.join(' ')} timed out after ${timeout / 1000} s`);
  const out = `${stdout}${stderr}`.trim();
  const code = p.exitCode ?? 1; // killed by a signal: no exit code of its own
  if (check && code) throw new Failed(`${cmd.join(' ')} failed (${code}): ${out.slice(-3000)}`);
  return [code, out];
}

// Seconds-based time, injectable in tests through spyOn.
export const clock = {
  now: (): number => Date.now() / 1000,
  monotonic: (): number => performance.now() / 1000,
  sleep: (seconds: number): Promise<void> => Bun.sleep(seconds * 1000),
};

export type Sleep = (seconds: number) => Promise<void>;

// Runs changes for real, or on a dry run only prints them. Reads always run: a dry run must see the real state.
export class Plan {
  readonly dry: boolean;

  constructor(dry: boolean) {
    this.dry = dry;
  }

  async do<T = unknown>(
    what: string,
    cmd?: string[] | null,
    fn?: () => T | Promise<T>,
  ): Promise<T | string | undefined> {
    OUT.changes.push({ change: what, command: cmd ?? null, done: !this.dry });
    if (this.dry) {
      say(`  would ${what}${cmd ? `: ${cmd.join(' ')}` : ''}`);
      return undefined;
    }
    say(`  ${what}`);
    if (cmd) return run(cmd)[1];
    return fn ? await fn() : undefined;
  }
}

export interface Owner {
  uid: number;
  gid: number;
}

// text to path whole (a temporary file beside it, renamed over it), so readers never see half a file; the temporary
// file gets its mode and owner before it holds anything.
export function writeAtomic(path: string, text: string, mode = 0o644, owner?: Owner): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileAtomic(path, text, owner ? { mode, owner } : { mode });
  if ((statSync(path).mode & 0o7777) !== mode) chmodSync(path, mode); // the umask aside
}

// JSON as Python's json.dumps wrote it: indent n, or one line with ', ' and ': ' between items.
export function dumps(data: unknown, indent?: number): string {
  if (indent !== undefined) return JSON.stringify(data, null, indent);
  return oneLine(data);
}

function oneLine(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(oneLine).join(', ')}]`;
  if (typeof v === 'object' && v !== null) {
    return `{${Object.entries(v)
      .filter(([, x]) => x !== undefined)
      .map(([k, x]) => `${JSON.stringify(k)}: ${oneLine(x)}`)
      .join(', ')}}`;
  }
  return v === undefined ? 'null' : JSON.stringify(v);
}

export function writeJson(path: string, data: unknown, indent?: number, mode = 0o644): void {
  writeAtomic(path, dumps(data, indent), mode);
}

// True when the file was (re)written.
export function writeIfChanged(path: string, text: string, mode = 0o644): boolean {
  if (!differs(path, text)) return false;
  writeAtomic(path, text, mode);
  return true;
}

// An edit of a file someone set up (cluster.toml: 0640 root:agentlab): written only when it changes, keeping its mode
// and owner.
export function editKeeping(path: string, text: string): boolean {
  if (!differs(path, text)) return false;
  const st = statSync(path, { throwIfNoEntry: false });
  if (!st) return writeIfChanged(path, text);
  writeAtomic(path, text, st.mode & 0o7777, { uid: st.uid, gid: st.gid });
  return true;
}

export function differs(path: string, text: string): boolean {
  try {
    return readFileSync(path, 'utf8') !== text;
  } catch {
    return true;
  }
}

export function readText(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

export function loadJson(path: string): unknown {
  const text = readText(path);
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

export function isObject(v: unknown): v is Json {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

// A JSON object from a file, {} when missing, unreadable or not an object.
export function loadObject(path: string): Json {
  const got = loadJson(path);
  return isObject(got) ? got : {};
}

// Now, to the second, for a 'written at' field: in UTC, or the host's local time with its offset.
export function stamp(utc = false, at: Date = new Date()): string {
  if (utc) return at.toISOString().replace(/\.\d{3}Z$/, '+00:00');
  const off = -at.getTimezoneOffset();
  const pad = (n: number): string => String(Math.abs(n)).padStart(2, '0');
  const local = new Date(at.getTime() + off * 60_000).toISOString().slice(0, 19);
  return `${local}${off >= 0 ? '+' : '-'}${pad(Math.trunc(off / 60))}:${pad(off % 60)}`;
}

export function isRoot(): boolean {
  return process.geteuid?.() === 0;
}

export function needRoot(what: string): void {
  if (!isRoot()) throw new Failed(`${what} needs root: run it with sudo`);
}

export function chown(path: string, uid: number, gid = uid): void {
  chownSync(path, uid, gid);
}

export function exists(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch {
    return false;
  }
}

export function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export function fileSize(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

// Whether a folder is a mount point (its device differs from its parent's, or it is the root).
export function isMount(path: string): boolean {
  try {
    const here = statSync(path);
    if (!here.isDirectory()) return false;
    const up = statSync(resolve(path, '..'));
    return here.dev !== up.dev || here.ino === up.ino;
  } catch {
    return false;
  }
}

export function which(program: string): string | null {
  return Bun.which(program);
}

// f'{n:g}' for the numbers agentlab prints (hours, CPUs).
export function g(n: number): string {
  return Number.isInteger(n) ? String(n) : String(Number(n.toPrecision(6)));
}

// A number with `digits` decimals, as Python's f'{n:.1f}' prints it.
export function fixed(n: number, digits: number): string {
  return n.toFixed(digits);
}

export const LOCK = '/run/agentlab-agentctl.lock'; // held by the agentctl change running now

// 'pid N (agentctl …), for 3h' from what the holder wrote into the lock file, or ''.
export function lockHolder(path: string = LOCK): string {
  let text: string;
  let age: number;
  try {
    text = readFileSync(path, 'utf8').trim();
    age = clock.now() - statSync(path).mtimeMs / 1000;
  } catch {
    return '';
  }
  if (!text) return '';
  const at = text.indexOf(' ');
  const [pid, cmd] = at < 0 ? [text, ''] : [text.slice(0, at), text.slice(at + 1)];
  return `pid ${pid} (agentctl ${cmd}), for ${(age / 3600).toFixed(1)} h`;
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : str(error);
}

// A value read from JSON as text: strings as they are, numbers and booleans in words, anything else as JSON.
export function str(v: unknown): string {
  if (typeof v === 'string') return v;
  if (v === null || v === undefined) return '';
  if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') return String(v);
  return JSON.stringify(v);
}
