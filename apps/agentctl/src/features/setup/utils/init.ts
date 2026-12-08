// `agentctl init`: PATH, the `agentlab` group and a starter cluster.toml; never overwrites a config.
import {
  accessSync,
  chmodSync,
  chownSync,
  constants,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import * as config from '../../../utils/config.ts';
import {
  exists,
  Failed,
  LAUNCHER,
  Needs,
  Plan,
  REPO,
  run,
  say,
  writeAtomic,
  type RunOptions,
} from '../../../utils/util.ts';

export const GROUP = 'agentlab';

// What init reads of a group (getent's line).
export interface Group {
  gid: number;
  members: string[];
}

export type GetGroup = (name: string) => Group | null;

export interface InitResult {
  next: string[];
}

export interface EditResult {
  checked: boolean;
  agents?: number;
}

export function getGroup(name: string): Group | null {
  const [rc, out] = run(['getent', 'group', name], { check: false });
  if (rc) return null;
  const [, , gid = '', members = ''] = out.trim().split(':');
  return { gid: Number(gid), members: members.split(',').filter(Boolean) };
}

function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

function realpath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

export async function link(plan: Plan, binDir: string, target: string): Promise<void> {
  const path = join(binDir, 'agentctl');
  if (isLink(path) && realpath(path) === realpath(target)) return;
  if (exists(path) && !isLink(path)) {
    throw new Failed(`${path} exists and is not a link to agentlab: move it away, then re-run agentctl init`);
  }
  await plan.do(`link ${path} -> ${target}`, null, () => {
    mkdirSync(binDir, { recursive: true });
    if (isLink(path)) unlinkSync(path);
    symlinkSync(target, path);
  });
}

// True when the user was added to the group (they must log in again).
export async function group(plan: Plan, name: string, user: string, get: GetGroup = getGroup): Promise<boolean> {
  if (get(name) === null) await plan.do(`create group ${name}`, ['groupadd', '--system', name]);
  if (user && user !== 'root') {
    const g = get(name);
    if (!g?.members.includes(user)) {
      await plan.do(`add ${user} to group ${name}`, ['usermod', '-aG', name, user]);
      return true;
    }
  }
  return false;
}

export async function configFile(
  plan: Plan,
  path: string,
  example: string,
  name: string,
  get: GetGroup = getGroup,
): Promise<void> {
  if (exists(path)) {
    say(`  kept ${path} (init never overwrites it)`);
    // a pre-existing config must stay readable by the group; only ownership and mode change, never content
    const g = get(name);
    const st = statSync(path);
    if (g && (st.gid !== g.gid || (st.mode & 0o777) !== 0o640)) {
      const gid = g.gid;
      await plan.do(`set ${path} to root:${name} 0640`, null, () => {
        chownSync(path, 0, gid);
        chmodSync(path, 0o640);
      });
    }
    return;
  }
  await plan.do(`create ${path} from cluster.example.toml (root:${name} 0640)`, null, () => {
    mkdirSync(dirname(path), { recursive: true, mode: 0o755 });
    const g = get(name);
    writeAtomic(path, readFileSync(example, 'utf8'), 0o640, { uid: 0, gid: g ? g.gid : 0 });
  });
}

export interface InitOptions {
  binDir?: string;
  user?: string;
  get?: GetGroup;
  plan?: Plan;
}

export async function init(configPath: string, opts: InitOptions = {}): Promise<InitResult> {
  const plan = opts.plan ?? new Plan(false);
  const get = opts.get ?? getGroup;
  const user = opts.user ?? process.env['SUDO_USER'] ?? '';
  await link(plan, opts.binDir ?? '/usr/local/bin', LAUNCHER);
  const joined = await group(plan, GROUP, user, get);
  await configFile(plan, configPath, join(REPO, 'cluster.example.toml'), GROUP, get);
  const steps = [
    'agentctl setup             # a few questions, then everything is installed and started',
    `(or edit ${configPath} yourself, then: agentctl install && agentctl apply)`,
  ];
  if (joined) steps.unshift(`log out and back in (or run \`newgrp ${GROUP}\`) so ${user} is in the ${GROUP} group`);
  say('next:');
  for (const s of steps) say(`  ${s}`);
  return { next: steps };
}

export type Runner = (cmd: string[], opts?: RunOptions) => [number, string];

export interface EditOptions {
  editor?: string;
  runner?: Runner;
  isatty?: boolean;
}

function writable(path: string): boolean {
  try {
    accessSync(path, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

// Edit the config in $VISUAL / $EDITOR (via sudoedit when not writable), then check it.
export function edit(configPath: string, opts: EditOptions = {}): EditResult {
  if (!(opts.isatty ?? process.stdin.isTTY)) {
    throw new Needs(`config edit opens an editor and needs a terminal: edit ${configPath} directly instead`);
  }
  if (!exists(configPath)) throw new Failed(`${configPath} not found: run agentctl init first`);
  const editor = opts.editor || process.env['VISUAL'] || process.env['EDITOR'] || 'nano';
  const runner = opts.runner ?? run;
  if (writable(configPath)) {
    runner(['sh', '-c', `${editor} "$1"`, 'editor', configPath], { check: false, capture: false });
  } else {
    runner(['sudoedit', configPath], { check: false, capture: false, env: { ...process.env, SUDO_EDITOR: editor } });
  }
  let cfg: config.Cluster;
  try {
    cfg = config.load(configPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EACCES') {
      say(`saved; you cannot read ${configPath} to check it: run agentctl doctor (as a member of ${GROUP})`);
      return { checked: false };
    }
    throw error;
  }
  say(`${configPath} is valid: ${cfg.agents.length} agents, auth ${cfg.auth.mode}`);
  return { checked: true, agents: cfg.agents.length };
}
