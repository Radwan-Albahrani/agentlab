// Which commands need root; host-changing ones re-run through sudo -n, exit 2 when a password is needed. The re-run
// goes through the launcher (cli/agentctl), never Bun directly, so the environment is rebuilt the same way.
import { accessSync, constants, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { Args } from '../utils/args.ts';
import { backup } from '../features/backups/index.ts';
import * as config from '../utils/config.ts';
import { isRoot, LAUNCHER, Needs, run, which } from '../utils/util.ts';

export function dockerOk(): boolean {
  if (!which('docker')) return false;
  try {
    return run(['docker', 'info', '--format', '{{.ID}}'], { check: false, timeout: 15 })[0] === 0;
  } catch {
    return false;
  }
}

export const host = { dockerOk, isRoot, which, isatty: (): boolean => process.stdin.isTTY };

function can(path: string, mode: number): boolean {
  try {
    accessSync(path, mode);
    return true;
  } catch {
    return false;
  }
}

export function readable(path: string): boolean {
  return !path || can(path, constants.R_OK);
}

function loadOrDenied(path: string): config.Cluster | 'denied' {
  try {
    return config.load(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EACCES') return 'denied';
    throw error;
  }
}

// Whether a dry run needs root: only when the caller can't read the config, Docker or the Cloudflare token.
export function dryRunNeedsRoot(args: Args): boolean {
  if (!readable(args.config)) return true;
  const cfg = loadOrDenied(args.config);
  if (cfg === 'denied') return true;
  if (!host.dockerOk()) return true;
  const token = cfg.cloudflare.api_token_file;
  const folder = dirname(token);
  let isFolder = false;
  try {
    isFolder = statSync(folder).isDirectory();
  } catch {
    isFolder = false;
  }
  if (isFolder && !can(folder, constants.R_OK | constants.X_OK)) return true;
  let present = false;
  try {
    statSync(token);
    present = true;
  } catch {
    present = false;
  }
  return present && !readable(token);
}

function backupsReadable(args: Args): boolean {
  const cfg = loadOrDenied(args.config);
  if (cfg === 'denied') return false;
  const folder = backup.root(cfg);
  try {
    statSync(folder);
  } catch {
    return true;
  }
  return can(folder, constants.R_OK | constants.X_OK);
}

// True when this command must run as root.
export function needsRoot(args: Args): boolean {
  const { cmd, action } = args;
  if (cmd === 'doctor' || cmd === 'status' || cmd === 'config') return false;
  if ((cmd === 'agent' || cmd === 'disk') && action === 'list') return false;
  if (cmd === 'backup' && action === 'list') return !backupsReadable(args);
  if (cmd === 'images') return !host.dockerOk();
  if (args.flag('dry_run')) return cmd === 'apply' ? dryRunNeedsRoot(args) : !readable(args.config);
  if (cmd === 'agent' && action === 'remove' && !(args.flag('yes') || args.flag('keep_data')))
    return !readable(args.config);
  return true;
}

export function interactive(args: Args): boolean {
  return !args.json && host.isatty();
}

// The same command again as root (--config made absolute, since sudo resets the environment).
export function sudoArgv(args: Args, argv: string[]): string[] {
  const flags = interactive(args) ? [] : ['-n'];
  return ['sudo', ...flags, LAUNCHER, '--config', resolve(args.config), ...argv];
}

export type Exec = (cmd: string[]) => never;

// Replace this process with `cmd` (Bun has no exec: the child inherits the terminal, and its exit is ours). The
// environment is passed as it is now: without `env`, Bun hands the child the one this process started with.
export function exec(cmd: string[]): never {
  const p = Bun.spawnSync(cmd, { env: process.env, stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' });
  process.exit(p.success ? 0 : p.exitCode || 1);
}

// Re-run through sudo when needed; throw Needs when sudo would prompt and nobody can type.
export function elevate(args: Args, argv: string[], execute: Exec = exec): void {
  if (host.isRoot() || !needsRoot(args)) return;
  const shown = `sudo agentctl ${argv.map(quote).join(' ')}`;
  if (!host.which('sudo')) throw needsSudo(shown, 'sudo is not installed');
  if (!interactive(args) && run(['sudo', '-n', 'true'], { check: false })[0]) {
    throw needsSudo(shown, 'it needs root and sudo asks for a password');
  }
  execute(sudoArgv(args, argv));
}

// shlex.quote: a word the shell reads back as it is.
export function quote(word: string): string {
  if (word && /^[\w@%+=:,./-]+$/.test(word)) return word;
  return `'${word.replaceAll("'", `'"'"'`)}'`;
}

function needsSudo(shown: string, why: string): Needs {
  const e = new Needs(
    `${why}: run \`${shown}\` yourself, or allow passwordless sudo for agentctl ` +
      `(e.g. /etc/sudoers.d/agentctl: \`<user> ALL=(root) NOPASSWD: ${LAUNCHER} *\`)`,
  );
  e.result = { needs: 'sudo', command: shown };
  return e;
}
