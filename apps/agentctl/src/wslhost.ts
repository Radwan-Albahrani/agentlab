// On WSL: the Windows task that starts this distro at boot and again whenever it stops ([cluster] wsl_autostart).
import { accessSync, constants, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Cluster } from './config.ts';
import { readText, REPO, run, warn, writeIfChanged, type Plan } from './util.ts';

export const POWERSHELL = '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe';
export const TASK = "-TaskPath '\\agentlab\\' -TaskName 'Autostart'";
export const SCRIPT = join(REPO, 'host', 'wsl', 'autostart.ps1');
const TRIGGERS: Record<string, string> = { MSFT_TaskBootTrigger: 'boot', MSFT_TaskLogonTrigger: 'sign-in' };

export interface Task {
  state: string; // Windows' own: Ready, Running, Disabled...
  trigger: string; // 'boot', 'sign-in', or Windows' trigger class name
  arguments: string;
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
};

export function isWsl(): boolean {
  return host.isWsl();
}

// This distro's name: WSL sets it for commands started from Windows; systemd services remember the last one.
export function distro(cfg: Cluster, save = true): string {
  const saved = join(cfg.data, 'state', 'wsl-distro');
  const name = process.env['WSL_DISTRO_NAME'] ?? '';
  if (/^[\w.-]+$/.test(name)) {
    if (save) writeIfChanged(saved, `${name}\n`);
    return name;
  }
  return (readText(saved) ?? '').trim();
}

// [exit code, output] of a Windows PowerShell command.
export function ps(command: string): [number, string] {
  return run([POWERSHELL, '-NoProfile', '-NonInteractive', '-Command', command], { check: false, timeout: 120 });
}

// The task's powershell.exe arguments: the loop itself, encoded, so no file on the Windows side can go stale.
export function taskArguments(name: string): string {
  const body = readFileSync(SCRIPT, 'utf8')
    .split(/(?<=\n)/)
    .filter((line) => !line.trimStart().startsWith('#'))
    .join('');
  const code = Buffer.from(`$Distro = '${name}'\n${body}`, 'utf16le').toString('base64');
  return `-NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand ${code}`;
}

// The registered task, or null.
export function task(): Task | null {
  const [rc, out] = ps(
    `$t = Get-ScheduledTask ${TASK} -ErrorAction SilentlyContinue; ` +
      'if ($t) { [string]$t.State; $t.Triggers[0].CimClass.CimClassName; $t.Actions[0].Arguments }',
  );
  const lines = out
    .split('\n')
    .map((x) => x.trim())
    .filter(Boolean);
  if (rc !== 0 || lines.length < 3) return null;
  const [state = '', trigger = '', args = ''] = lines;
  return { state, trigger: TRIGGERS[trigger] ?? trigger, arguments: args };
}

// In one PowerShell call: leave a matching task alone, else (re)register it, at boot when Windows lets us (admin) or
// else at sign-in, and start it. -> 'same', 'boot', 'sign-in', or '' on failure
export function register(want: string): string {
  const [rc, out] = ps(
    `$want = '${want}'; ` +
      `$t = Get-ScheduledTask ${TASK} -ErrorAction SilentlyContinue; ` +
      "if ($t -and $t.Actions[0].Arguments -eq $want) { 'same'; return }; " +
      "$a = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $want; " +
      '$s = New-ScheduledTaskSettingsSet -ExecutionTimeLimit 0 -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries ' +
      '-MultipleInstances IgnoreNew -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1); ' +
      '$me = "$env:USERDOMAIN\\$env:USERNAME"; ' +
      'try { ' +
      '$p = New-ScheduledTaskPrincipal -UserId $me -LogonType S4U -RunLevel Highest; ' +
      `Register-ScheduledTask ${TASK} -Action $a -Trigger (New-ScheduledTaskTrigger -AtStartup) -Principal $p ` +
      "-Settings $s -Force -ErrorAction Stop | Out-Null; $how = 'boot' " +
      '} catch { ' +
      '$p = New-ScheduledTaskPrincipal -UserId $me -LogonType Interactive; ' +
      `Register-ScheduledTask ${TASK} -Action $a -Trigger (New-ScheduledTaskTrigger -AtLogOn -User $me) ` +
      "-Principal $p -Settings $s -Force | Out-Null; $how = 'sign-in' " +
      '}; ' +
      // a running copy of the old loop keeps the distro up; the new one takes over from the next boot
      `if ((Get-ScheduledTask ${TASK}).State -ne 'Running') { Start-ScheduledTask ${TASK} }; $how`,
  );
  const found = [...out.matchAll(/^(same|boot|sign-in)\s*$/gm)].map((m) => m[1] ?? '');
  if (rc || !found.length) {
    warn(`could not register the WSL autostart task: ${out.trim().slice(0, 300)}`);
    return '';
  }
  return found.at(-1) ?? '';
}

// Register (or, with wsl_autostart = false, remove) the task; problems only warn, they never stop an apply.
export async function ensure(cfg: Cluster, plan: Plan): Promise<void> {
  if (!isWsl() || !host.canRun(POWERSHELL)) return;
  if (!cfg.wsl_autostart) {
    const [, out] = ps(`if (Get-ScheduledTask ${TASK} -ErrorAction SilentlyContinue) { "found" }`);
    if (out.includes('found')) {
      await plan.do('remove the WSL autostart task ([cluster] wsl_autostart = false)', null, () =>
        ps(`Unregister-ScheduledTask ${TASK} -Confirm:$false`),
      );
    }
    return;
  }
  const name = distro(cfg, !plan.dry);
  if (!name) {
    warn('WSL autostart: run agentctl apply once from a WSL terminal so it learns the distro name');
    return;
  }
  if (plan.dry) {
    const t = task();
    if (!t || t.arguments !== taskArguments(name)) await plan.do(`register the WSL autostart task for ${name}`);
    return;
  }
  const how = register(taskArguments(name));
  if (how === 'boot' || how === 'sign-in')
    await plan.do(`registered the WSL autostart task for ${name} (starts at ${how})`);
  if (how === 'sign-in') {
    warn(
      'WSL autostart starts at Windows sign-in: run `agentctl apply` once from a WSL terminal opened as ' +
        'administrator so it starts at boot, signed in or not',
    );
  }
}
