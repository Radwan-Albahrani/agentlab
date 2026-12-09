// On WSL: agentlab's two Windows tasks ([cluster] wsl_autostart, [wsl]). agentlab-boot attaches the disks, starts the
// distro and keeps it up; agentlab-watchdog shuts a frozen WSL down so the boot task brings it back. Their scripts are
// generated from host/wsl into WINDOWS_DATA; apply registers both and retires the hand-made tasks they replace.
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { replaceFile } from '@agentlab/platform/files/safe';
import { COMPACT_AFTER, writeCompactRequest } from '@agentlab/platform/storage/wsl';
import type { Cluster } from '../../../utils/config.ts';
import { gib, usage } from '../../storage/index.ts';
import { diff } from '../../host-agent/index.ts';
import { machine, stateOf } from '../../../utils/machine.ts';
import { readText, REPO, run, say, sizeBytes, warn, writeIfChanged, type Plan } from '../../../utils/util.ts';
import * as verified from '../../../utils/verified.ts';

const WSL_VERIFIED = 'wsl-tasks';

export const POWERSHELL = '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe';
// agentlab's folder on Windows: on the system drive, so it is there the moment Windows boots
export const WINDOWS_DATA = 'C:\\ProgramData\\agentlab';
export const DATA = '/mnt/c/ProgramData/agentlab'; // the same folder from WSL
// One JSON line per watchdog firing ({at, kind: 'watchdog', action, reason}); the host alerts once per line.
export const WATCHDOG_EVENTS = `${DATA}/watchdog.jsonl`;
export const WATCHDOG_STATE = `${DATA}/watchdog.state`; // "<state> <misses>"
export const WATCHDOG_LAST = `${DATA}/watchdog.last`; // "<UTC time> <what its last run saw>"
export const BOOT_UP = `${DATA}/boot.up`; // when the boot task's keepalive last started; gone while WSL is down
// Windows paths (linuxPath from WSL). compact.request: "<UTC time> <why>", the boot task compacts at compact_time;
// compact.last: its last compaction, one JSON line (Compaction).
export const COMPACT_REQUEST = `${WINDOWS_DATA}\\compact.request`;
export const COMPACT_LAST = `${WINDOWS_DATA}\\compact.last`;
export const DISK_ROOM = 10 * 2 ** 30; // a smaller cap must leave this much free beside what the disk holds
export const TASK_PATH = '\\agentlab\\';
export const BOOT_TASK = 'agentlab-boot';
export const WATCHDOG_TASK = 'agentlab-watchdog';
const RETIRED_AUTOSTART = 'Autostart'; // agentlab's earlier task in \agentlab\, which agentlab-boot replaces
export const WATCHDOG_EVERY_MIN = 2;
export const WATCHDOG_LIMIT = 3; // missed probes in a row before a restart
const TEMPLATES = join(REPO, 'host', 'wsl');
const TRIGGERS: Record<string, string> = {
  MSFT_TaskBootTrigger: 'boot',
  MSFT_TaskLogonTrigger: 'sign-in',
  MSFT_TaskTimeTrigger: 'schedule',
};

// The watchdog's states, as watchdog.ps1 names them (it is PowerShell, so this is its written-down machine).
export const WATCHDOG = machine('WSL watchdog', {
  ok: ['missing'],
  missing: ['ok', 'restarting'], // missing(n) -> missing(n + 1) keeps the state and counts
  restarting: ['recovered', 'missing'], // missing: it froze again before it answered once
  recovered: ['ok', 'missing'],
});
export type WatchdogState = (typeof WATCHDOG.states)[number];
export const WATCHDOG_ACTIONS = ['restart', 'recovered', 'boot-task-started'] as const;
export type WatchdogAction = (typeof WATCHDOG_ACTIONS)[number];

export interface WatchdogEvent {
  at: string; // ISO time, UTC
  kind: 'watchdog';
  action: WatchdogAction;
  reason: string;
}

export interface Task {
  path: string;
  name: string;
  state: string; // Windows' own: Ready, Running, Disabled...
  trigger: string; // 'boot', 'sign-in', 'schedule', or Windows' trigger class name
  execute: string;
  arguments: string;
  last_run: string; // ISO time, '' never
  last_result: number;
}

// What boot.ps1 writes to compact.last.
export interface Compaction {
  at: string; // ISO time, UTC
  ok: boolean;
  why: string; // 'weekly' or 'asked: <the request>'
  before: number; // the disk file's bytes on Windows
  after: number;
  detail: string;
}

export interface Script {
  name: string;
  path: string; // from WSL
  windows: string;
  text: string;
}

export const host = {
  isWsl: (): boolean => {
    try {
      return readFileSync('/proc/version', 'utf8').toLowerCase().includes('microsoft');
    } catch {
      return false;
    }
  },
  canRun: (path: string): boolean => {
    try {
      accessSync(path, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  },
  mnt: '/mnt', // where WSL mounts the Windows drives
  write: (s: Script): void => {
    mkdirSync(dirname(s.path), { recursive: true });
    writeFileSync(s.path, s.text); // a Windows drive: no modes or owners to keep
  },
  // the distro name WSL gave its /init (beside systemd), which services started by systemd don't inherit
  initDistro: (): string => {
    for (const pid of readdirSync('/proc').filter((x) => /^\d+$/.test(x) && Number(x) < 100)) {
      try {
        if (readFileSync(`/proc/${pid}/comm`, 'utf8').trim() !== 'init') continue;
        const env = readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0');
        const name = env.find((x) => x.startsWith('WSL2_DISTRO_NAME='))?.slice('WSL2_DISTRO_NAME='.length);
        if (name) return name;
      } catch {
        // gone, or not ours to read
      }
    }
    return '';
  },
  // the distro's own disk as Linux sees it: the block device mounted at / (its size is the vhdx's virtual size)
  rootDisk: (): { size: number; used: number } | null => {
    const source = (readText('/proc/mounts') ?? '')
      .split('\n')
      .map((l) => l.split(' '))
      .findLast((f) => f[1] === '/')?.[0];
    const sectors = Number(readText(`/sys/class/block/${(source ?? '').replace(/^\/dev\//, '')}/size`) ?? 0);
    const fs = usage('/');
    return source && sectors && fs ? { size: sectors * 512, used: fs.used } : null;
  },
  // hand freed blocks back to the disks below (the pool's loop image, then the vhdx), so compacting reclaims them
  trim: (): void => {
    run(['fstrim', '-a'], { check: false, timeout: 600 });
  },
};

export function isWsl(): boolean {
  return host.isWsl();
}

// This distro's name: WSL sets it for commands started from Windows and for init; the last one found is remembered.
export function distro(cfg: Cluster, save = true): string {
  const saved = join(cfg.data, 'state', 'wsl-distro');
  for (const name of [process.env['WSL_DISTRO_NAME'] ?? '', host.initDistro()]) {
    if (!/^[\w.-]+$/.test(name)) continue;
    if (save) writeIfChanged(saved, `${name}\n`);
    return name;
  }
  return (readText(saved) ?? '').trim();
}

// [exit code, output] of a Windows PowerShell command, started from C:\ (WSL can't start a Windows program in a folder
// whose \\wsl.localhost path is too long for Windows).
export function ps(command: string, timeout = 120): [number, string] {
  return run([POWERSHELL, '-NoProfile', '-NonInteractive', '-Command', command], {
    check: false,
    timeout,
    cwd: '/mnt/c',
  });
}

// A PowerShell single-quoted string.
export function quote(text: string): string {
  return `'${text.replaceAll("'", "''")}'`;
}

function list(items: string[]): string {
  return `@(${items.map(quote).join(', ')})`;
}

// C:\x\y -> /mnt/c/x/y
export function linuxPath(windows: string): string {
  const m = /^([A-Za-z]):\\(.*)$/.exec(windows);
  if (!m) return '';
  return `${host.mnt}/${(m[1] ?? '').toLowerCase()}/${(m[2] ?? '').replaceAll('\\', '/')}`;
}

// The cap the boot task sets on the distro's whole disk: the [storage] budget plus [wsl] disk_headroom (the OS, the
// host's own Docker), in whole MiB (what wsl --resize takes). 0 leaves it as it is, with why: a cap below what the
// disk holds plus DISK_ROOM is never asked for.
export function diskCap(cfg: Cluster): { bytes: number; held: string } {
  const bytes = sizeBytes(cfg.storage.budget) + sizeBytes(cfg.wsl.disk_headroom);
  const want = Math.floor(bytes / 2 ** 20) * 2 ** 20;
  const disk = host.rootDisk();
  if (disk && want < disk.size && want < disk.used + DISK_ROOM) {
    return {
      bytes: 0,
      held:
        `not shrinking the WSL disk to ${gib(want)} ([storage] budget + [wsl] disk_headroom): it holds ` +
        `${gib(disk.used)} and needs ${gib(DISK_ROOM)} free beside it. Free space (sudo agentctl storage clean) or ` +
        'raise [wsl] disk_headroom',
    };
  }
  return { bytes: want, held: '' };
}

// The two scripts, as agentctl writes them: the settings from cluster.toml, then the template.
export function scripts(cfg: Cluster, name: string): Script[] {
  const head = (template: string): string =>
    `# Written by agentctl apply from cluster.toml and agentlab's host/wsl/${template}: changes here are replaced.\n` +
    `$Distro = ${quote(name)}\n$Dir = ${quote(WINDOWS_DATA)}\n`;
  const boot =
    `$Vhds = ${list(cfg.wsl.vhds)}\n$Mounts = ${list(cfg.wsl.mounts)}\n` +
    `$DiskSize = ${String(diskCap(cfg).bytes)}\n$DiskFixed = ${cfg.wsl.disk_type === 'fixed' ? '$true' : '$false'}\n` +
    `$CompactAt = ${quote(cfg.wsl.compact_time)}\n`;
  const watchdog = `$TaskPath = ${quote(TASK_PATH)}\n$BootTask = ${quote(BOOT_TASK)}\n$Limit = ${String(WATCHDOG_LIMIT)}\n`;
  const make = (file: string, settings: string): Script => ({
    name: file,
    path: linuxPath(`${WINDOWS_DATA}\\${file}`),
    windows: `${WINDOWS_DATA}\\${file}`,
    text: head(file) + settings + readFileSync(join(TEMPLATES, file), 'utf8'),
  });
  const out = [make('boot.ps1', boot)];
  if (cfg.wsl.watchdog) out.push(make('watchdog.ps1', watchdog));
  return out;
}

// What a task runs: Windows PowerShell on its script.
export function taskArguments(script: Script): string {
  return `-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "${script.windows}"`;
}

function splitTask(full: string): [string, string] {
  const i = full.lastIndexOf('\\');
  return [full.slice(0, i + 1), full.slice(i + 1)];
}

// The tasks that exist of these ('\Folder\Name'), and whether this session may register boot tasks (admin).
export function tasks(names: string[]): { admin: boolean; tasks: Task[] } {
  const wanted = names.map((n) => {
    const [path, name] = splitTask(n);
    return `@(${quote(path)}, ${quote(name)})`;
  });
  const [rc, out] = ps(
    '$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(' +
      '[Security.Principal.WindowsBuiltInRole]::Administrator); ' +
      `$found = @(foreach ($w in @(${wanted.join(', ')})) { ` +
      '$t = Get-ScheduledTask -TaskPath $w[0] -TaskName $w[1] -ErrorAction SilentlyContinue; if (-not $t) { continue }; ' +
      '$i = $t | Get-ScheduledTaskInfo; ' +
      '$last = if ($i.LastRunTime -and $i.LastRunTime.Year -gt 2000) { $i.LastRunTime.ToUniversalTime().ToString("o") } else { "" }; ' +
      '[pscustomobject]@{ path = $t.TaskPath; name = $t.TaskName; state = [string]$t.State; ' +
      'trigger = [string]$t.Triggers[0].CimClass.CimClassName; execute = [string]$t.Actions[0].Execute; ' +
      'arguments = [string]$t.Actions[0].Arguments; last_run = $last; last_result = [int64]$i.LastTaskResult } }); ' +
      'ConvertTo-Json -Compress -Depth 3 -InputObject ([pscustomobject]@{ admin = $admin; tasks = $found })',
  );
  const line = out.split('\n').find((l) => l.trim().startsWith('{')) ?? '';
  if (rc !== 0 || !line) return { admin: false, tasks: [] };
  const got = JSON.parse(line) as { admin: boolean; tasks: Task[] | Task | null };
  const found = Array.isArray(got.tasks) ? got.tasks : got.tasks ? [got.tasks] : [];
  return { admin: got.admin, tasks: found.map((t) => ({ ...t, trigger: TRIGGERS[t.trigger] ?? t.trigger })) };
}

const full = (name: string): string => `${TASK_PATH}${name}`;

function same(t: Task | undefined, script: Script, trigger: string): boolean {
  return t?.execute === 'powershell.exe' && t.arguments === taskArguments(script) && t.trigger === trigger;
}

// The script a hand-made task runs (its -File), as a Windows path.
export function taskScript(t: Task): string {
  return /-File\s+"?([A-Za-z]:\\[^"]+?)"?(\s+-|$)/i.exec(t.arguments)?.[1] ?? '';
}

// PowerShell that registers one task, as admin at boot (S4U, highest) or else at this person's sign-in; -> its 'how'.
function registerCommand(name: string, script: Script, boot: boolean): string {
  const task = `-TaskPath ${quote(TASK_PATH)} -TaskName ${quote(name)}`;
  const every = `(New-TimeSpan -Minutes ${String(WATCHDOG_EVERY_MIN)})`;
  const atBoot = boot
    ? '(New-ScheduledTaskTrigger -AtStartup)'
    : `(New-ScheduledTaskTrigger -Once -At (Get-Date).Date -RepetitionInterval ${every})`;
  const atSignIn = boot ? '(New-ScheduledTaskTrigger -AtLogOn -User $me)' : atBoot;
  const settings = boot
    ? '-ExecutionTimeLimit 0 -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)'
    : '-ExecutionTimeLimit (New-TimeSpan -Minutes 10) -StartWhenAvailable';
  return (
    `$a = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument ${quote(taskArguments(script))}; ` +
    `$s = New-ScheduledTaskSettingsSet ${settings} -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries ` +
    '-MultipleInstances IgnoreNew; ' +
    'if ($admin) { ' +
    '$p = New-ScheduledTaskPrincipal -UserId $me -LogonType S4U -RunLevel Highest; ' +
    `Register-ScheduledTask ${task} -Action $a -Trigger ${atBoot} -Principal $p -Settings $s -Force ` +
    `-ErrorAction Stop | Out-Null; 'registered ${name} boot' ` +
    '} else { ' +
    '$p = New-ScheduledTaskPrincipal -UserId $me -LogonType Interactive; ' +
    `Register-ScheduledTask ${task} -Action $a -Trigger ${atSignIn} -Principal $p -Settings $s -Force ` +
    `-ErrorAction Stop | Out-Null; 'registered ${name} sign-in' }; `
  );
}

function removeCommand(full: string, stop: boolean): string {
  const [path, name] = splitTask(full);
  const task = `-TaskPath ${quote(path)} -TaskName ${quote(name)}`;
  return (
    `if (Get-ScheduledTask ${task} -ErrorAction SilentlyContinue) { ` +
    `Disable-ScheduledTask ${task} -ErrorAction Stop | Out-Null; ` +
    (stop ? `Stop-ScheduledTask ${task} -ErrorAction SilentlyContinue; ` : '') +
    `Unregister-ScheduledTask ${task} -Confirm:$false -ErrorAction Stop; ${quote(`removed ${full}`)} }; `
  );
}

// Write a script; false when Windows refuses it: C:\ProgramData\agentlab takes writes from Administrators and SYSTEM
// only, and WSL has admin rights only when the elevated boot task started it.
function writeScript(s: Script): boolean {
  try {
    host.write(s);
    return true;
  } catch (error) {
    if (['EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) return false;
    throw error;
  }
}

function differs(s: Script): boolean {
  return readText(s.path) !== s.text;
}

// How to bring out-of-date scripts up to date without admin rights now.
export const STALE_FIX =
  'restart WSL so the elevated agentlab-boot task starts it (wsl --shutdown from Windows), then run agentctl apply ' +
  'again; or run `sudo agentctl apply` from a WSL terminal opened as administrator';

function showDiff(plan: Plan, s: Script): void {
  if (plan.dry) for (const line of diff(s.path, s.text).split('\n')) say(`      ${line}`);
}

// Rename a hand-made file to <name>.retired, unless that is already done.
async function retireFile(windows: string, plan: Plan): Promise<void> {
  const path = linuxPath(windows);
  if (!path || !existsSync(path)) return;
  const kept = `${path}.retired`;
  if (existsSync(kept)) {
    warn(`not retiring ${windows}: ${windows}.retired already exists`);
    return;
  }
  await plan.do(`keep ${windows} as ${windows}.retired`, null, () => {
    replaceFile(path, kept);
  });
}

// Generate the scripts, register both tasks, start the boot task, then retire the hand-made ones and the earlier
// \agentlab\Autostart (only once agentlab's keepalive runs). Problems only warn, they never stop an apply.
export async function ensure(cfg: Cluster, plan: Plan): Promise<void> {
  if (!isWsl() || !host.canRun(POWERSHELL)) return;
  if (!cfg.wsl_autostart) {
    await remove(plan, '[cluster] wsl_autostart = false');
    return;
  }
  const name = distro(cfg, !plan.dry);
  if (!name) {
    warn('WSL boot task: run agentctl apply once from a WSL terminal so it learns the distro name');
    return;
  }
  const want = scripts(cfg, name);
  const held = diskCap(cfg).held;
  if (held) warn(held);
  const [boot, watchdog] = want;
  if (!boot) return;
  const ours = [full(BOOT_TASK), full(WATCHDOG_TASK)];
  const old = [full(RETIRED_AUTOSTART), ...cfg.wsl.retire_tasks];
  // the task list takes a PowerShell start (seconds): skipped while a run found these scripts and tasks in order
  const inOrder = verified.keyOf(
    want.map((s) => s.text),
    old,
    cfg.wsl.retire_files,
  );
  if (!plan.dry && want.every((s) => !differs(s)) && verified.fresh(cfg, WSL_VERIFIED, inOrder)) return;
  const now = tasks([...ours, ...old]);
  const find = (n: string): Task | undefined => now.tasks.find((t) => `${t.path}${t.name}` === n);

  const stale: Script[] = [];
  for (const s of want) {
    if (!differs(s)) continue;
    await plan.do(`write ${s.windows}`, null, () => {
      if (!writeScript(s)) stale.push(s);
    });
    showDiff(plan, s);
  }
  if (stale.length) {
    warn(
      `the WSL task scripts are out of date (${stale.map((s) => s.windows).join(', ')}): ${WINDOWS_DATA} takes writes ` +
        `only with Windows admin rights, and this session has none. The tasks keep their current scripts. To update ` +
        `them: ${STALE_FIX}`,
    );
    if (stale.some((s) => !existsSync(s.path))) {
      warn('a script that is not there yet is needed before its task can be registered: nothing was registered');
      return;
    }
  }
  const register: string[] = [];
  if (!same(find(full(BOOT_TASK)), boot, 'boot')) {
    await plan.do(`register the ${full(BOOT_TASK)} task for ${name} (at Windows startup; runs ${boot.windows})`);
    register.push(registerCommand(BOOT_TASK, boot, true));
  }
  if (watchdog && !same(find(full(WATCHDOG_TASK)), watchdog, 'schedule')) {
    await plan.do(
      `register the ${full(WATCHDOG_TASK)} task (every ${String(WATCHDOG_EVERY_MIN)} min; runs ${watchdog.windows})`,
    );
    register.push(registerCommand(WATCHDOG_TASK, watchdog, false));
  }
  if (!watchdog && find(full(WATCHDOG_TASK))) {
    await plan.do(`remove the ${full(WATCHDOG_TASK)} task ([wsl] watchdog = false)`);
    register.push(removeCommand(full(WATCHDOG_TASK), true));
  }
  const retiring = old.map(find).filter((t): t is Task => t !== undefined);
  const bootState = find(full(BOOT_TASK))?.state;
  const start = register.length > 0 || bootState !== 'Running';
  if (start && bootState !== 'Disabled') {
    await plan.do(
      retiring.length
        ? `start ${full(BOOT_TASK)} and wait up to 3 min for its keepalive, so WSL stays up while the old tasks go`
        : `start ${full(BOOT_TASK)}`,
    );
  }
  for (const t of retiring) {
    const script = taskScript(t);
    await plan.do(
      `disable, stop and remove the ${t.path}${t.name} task (${t.state.toLowerCase()}${script ? `; runs ${script}` : ''})`,
    );
  }
  const files = [...new Set([...retiring.map(taskScript).filter(Boolean), ...cfg.wsl.retire_files])];
  if (plan.dry) {
    for (const f of files) await retireFile(f, plan);
    if (!now.admin && (register.length || retiring.length)) {
      warn(
        'registering at Windows startup and removing the old tasks needs Windows admin: run apply from an elevated WSL terminal',
      );
    }
    return;
  }
  if (!register.length && !start && !retiring.length) {
    for (const f of cfg.wsl.retire_files) await retireFile(f, plan);
    if (!stale.length) verified.record(cfg, WSL_VERIFIED, inOrder);
    return;
  }
  if (retiring.length && !now.admin) {
    warn(
      `not replacing ${retiring.map((t) => t.path + t.name).join(', ')}: that needs Windows admin. Run ` +
        '`sudo agentctl apply` once from a WSL terminal opened as administrator',
    );
    return;
  }
  const bootTask = `-TaskPath ${quote(TASK_PATH)} -TaskName ${quote(BOOT_TASK)}`;
  const [rc, out] = ps(
    '$ErrorActionPreference = "Stop"; $me = "$env:USERDOMAIN\\$env:USERNAME"; ' +
      '$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(' +
      '[Security.Principal.WindowsBuiltInRole]::Administrator); ' +
      register.join('') +
      `$up = ${quote(`${WINDOWS_DATA}\\boot.up`)}; $since = (Get-Date).ToUniversalTime().AddSeconds(-5); ` +
      // a running copy of an older boot script keeps the distro up; the new one takes over from the next boot
      `$started = $false; if ((Get-ScheduledTask ${bootTask}).State -eq 'Ready') { ` +
      `Start-ScheduledTask ${bootTask}; $started = $true; 'started' }; ` +
      (retiring.length
        ? // the old tasks go only once agentlab's keepalive holds the distro up (boot.up written since the start)
          '$ready = $false; for ($i = 0; $i -lt 90 -and -not $ready; $i++) { ' +
          'if (Test-Path $up) { $at = [datetime]::Parse((Get-Content $up -Raw).Trim()).ToUniversalTime(); ' +
          '$ready = -not $started -or $at -ge $since }; if (-not $ready) { Start-Sleep 2 } }; ' +
          "if (-not $ready) { 'keepalive not up'; return }; 'keepalive up'; " +
          retiring.map((t) => removeCommand(`${t.path}${t.name}`, true)).join('')
        : ''),
    300,
  );
  const lines = out.split('\n').map((l) => l.trim());
  for (const l of lines.filter((x) => /^(registered|removed|started|keepalive)/.test(x))) say(`  ${l}`);
  if (rc !== 0) {
    warn(`the WSL boot tasks: ${out.trim().slice(-400)}`);
    return;
  }
  if (lines.includes('keepalive not up')) {
    warn(
      `${full(BOOT_TASK)} did not start its keepalive within 3 min, so the old tasks stay: see ${WINDOWS_DATA}\\boot.log`,
    );
    return;
  }
  if (lines.some((l) => l.endsWith(' sign-in'))) {
    warn(
      'the WSL boot tasks start at Windows sign-in: run `sudo agentctl apply` once from a WSL terminal opened as ' +
        'administrator so they start at boot, signed in or not',
    );
  }
  const removed = new Set(lines.filter((l) => l.startsWith('removed ')).map((l) => l.slice('removed '.length)));
  const gone = retiring.filter((t) => removed.has(`${t.path}${t.name}`));
  for (const f of new Set([...gone.map(taskScript).filter(Boolean), ...cfg.wsl.retire_files])) {
    await retireFile(f, plan);
  }
}

// Unregister agentlab's tasks and delete their scripts (the logs and watchdog events stay). A running boot task is
// not stopped: its keepalive ends with the next WSL shutdown.
export async function remove(plan: Plan, why: string): Promise<void> {
  if (!isWsl() || !host.canRun(POWERSHELL)) return;
  const names = [full(BOOT_TASK), full(WATCHDOG_TASK), full(RETIRED_AUTOSTART)];
  const found = tasks(names).tasks.map((t) => `${t.path}${t.name}`);
  for (const n of found) {
    await plan.do(`remove the ${n} task (${why})`, null, () => {
      const [path, name] = splitTask(n);
      const [rc, out] = ps(
        `Unregister-ScheduledTask -TaskPath ${quote(path)} -TaskName ${quote(name)} -Confirm:$false -ErrorAction Stop`,
      );
      if (rc) warn(`could not remove ${n}: ${out.trim().slice(0, 300)}`);
    });
  }
  for (const file of ['boot.ps1', 'watchdog.ps1', 'watchdog.state', 'boot.up', 'compact.request']) {
    const path = linuxPath(`${WINDOWS_DATA}\\${file}`);
    if (!existsSync(path)) continue;
    await plan.do(`delete ${WINDOWS_DATA}\\${file}`, null, () => {
      rmSync(path, { force: true });
    });
  }
}

// The watchdog's saved state, checked against its machine (an unknown one throws).
export function watchdogState(text: string | undefined): { state: WatchdogState; misses: number } {
  const [state = 'ok', misses = '0'] = (text ?? '').trim().split(/\s+/).filter(Boolean);
  return { state: stateOf(WATCHDOG, state), misses: Number(misses) || 0 };
}

// The firings in watchdog.jsonl, oldest first; a line that isn't one is skipped.
export function watchdogEvents(text: string | undefined): WatchdogEvent[] {
  const out: WatchdogEvent[] = [];
  for (const line of (text ?? '').split('\n')) {
    try {
      const e = JSON.parse(line) as Partial<WatchdogEvent>;
      const action = (WATCHDOG_ACTIONS as readonly string[]).includes(String(e.action));
      if (e.kind === 'watchdog' && action && typeof e.at === 'string' && typeof e.reason === 'string') {
        out.push(e as WatchdogEvent);
      }
    } catch {
      // a half-written last line, or a blank one
    }
  }
  return out;
}

// After a cleanup that freed at least COMPACT_AFTER: trim, then ask the boot task to compact the distro's disk at
// [wsl] compact_time, so Windows gets the space back. -> whether it asked.
export function requestCompaction(cfg: Cluster, freed: number, what: string): boolean {
  if (freed < COMPACT_AFTER || !cfg.wsl_autostart || cfg.wsl.disk_type === 'fixed' || !isWsl()) return false;
  host.trim();
  return writeCompactRequest(freed, what, linuxPath(COMPACT_REQUEST), true);
}

// The boot task's last compaction, or null when it has none (or the line isn't one).
export function lastCompaction(text: string | undefined): Compaction | null {
  try {
    const c = JSON.parse(text ?? '') as Partial<Compaction>;
    if (typeof c.at !== 'string' || typeof c.ok !== 'boolean') return null;
    return {
      at: c.at,
      ok: c.ok,
      why: String(c.why ?? ''),
      before: Number(c.before) || 0,
      after: Number(c.after) || 0,
      detail: String(c.detail ?? ''),
    };
  } catch {
    return null;
  }
}
