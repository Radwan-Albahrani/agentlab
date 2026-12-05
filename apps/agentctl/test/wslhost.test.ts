// The WSL host's Windows tasks: agentlab-boot and agentlab-watchdog, their generated scripts, the hand-made tasks they
// retire, removal, and the watchdog's states and events as the host reads them.
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Cluster } from '../src/config.ts';
import { IllegalStateError } from '../src/machine.ts';
import { OUT, Plan, REPO } from '../src/util.ts';
import * as wslhost from '../src/wslhost.ts';
import { problems, quiet, resolve, tempDir } from './helpers.ts';

let tmp: string;
let done: () => void;
let cfg: Cluster;
let calls: string[];
let listed: { admin: boolean; tasks: Partial<wslhost.Task>[] };
let reply: string;
let saved: string | undefined;

const OLD_BOOT = {
  path: '\\Homelab\\',
  name: 'Homelab Boot',
  state: 'Running',
  trigger: 'MSFT_TaskBootTrigger',
  execute: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
  arguments: '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File D:\\homelab\\scripts\\boot.ps1',
  last_run: '',
  last_result: 267009,
};

beforeEach(() => {
  [tmp, done] = tempDir();
  quiet();
  cfg = resolve();
  cfg.data = join(tmp, 'data');
  cfg.wsl_autostart = true;
  cfg.wsl = { ...cfg.wsl, vhds: ["E:\\WSL\\it's.vhd"], mounts: ['/srv/media'] };
  calls = [];
  listed = { admin: true, tasks: [] };
  reply = 'registered agentlab-boot boot\nregistered agentlab-watchdog boot\nstarted\n';
  saved = process.env['WSL_DISTRO_NAME'];
  process.env['WSL_DISTRO_NAME'] = 'Ubuntu-24.04';
  spyOn(wslhost.host, 'isWsl').mockReturnValue(true);
  spyOn(wslhost.host, 'canRun').mockReturnValue(true);
  spyOn(wslhost.host, 'initDistro').mockReturnValue('');
  wslhost.host.mnt = join(tmp, 'mnt');
  spyOn(wslhost, 'ps').mockImplementation((command) => {
    calls.push(command);
    if (command.includes('ConvertTo-Json')) return [0, JSON.stringify(listed)];
    return [0, reply];
  });
});

afterEach(() => {
  mock.restore();
  wslhost.host.mnt = '/mnt';
  if (saved === undefined) delete process.env['WSL_DISTRO_NAME'];
  else process.env['WSL_DISTRO_NAME'] = saved;
  done();
  quiet();
});

const data = (file: string): string => join(tmp, 'mnt', 'c', 'ProgramData', 'agentlab', file);
const changes = (): string[] => OUT.changes.map((c) => c.change);
const registers = (): string[] => calls.filter((c) => !c.includes('ConvertTo-Json'));

// A task as Windows lists it once agentlab registered it.
function ours(name: string, file: string, trigger: string, state = 'Running'): Partial<wslhost.Task> {
  const script = { name: file, path: '', windows: `${wslhost.WINDOWS_DATA}\\${file}`, text: '' };
  return {
    path: wslhost.TASK_PATH,
    name,
    state,
    trigger,
    execute: 'powershell.exe',
    arguments: wslhost.taskArguments(script),
    last_run: '',
    last_result: 0,
  };
}

describe('scripts', () => {
  test('each starts with its settings from cluster.toml, quoted for PowerShell, then the template', () => {
    const [boot, watchdog] = wslhost.scripts(cfg, 'Ubuntu-24.04');
    expect(boot?.text).toContain("$Distro = 'Ubuntu-24.04'\n");
    expect(boot?.text).toContain("$Vhds = @('E:\\WSL\\it''s.vhd')\n$Mounts = @('/srv/media')\n");
    expect(boot?.text).toEndWith(readFileSync(join(REPO, 'host', 'wsl', 'boot.ps1'), 'utf8'));
    expect(boot?.windows).toBe('C:\\ProgramData\\agentlab\\boot.ps1');
    expect(watchdog?.text).toContain("$BootTask = 'agentlab-boot'\n$Limit = 3\n");
  });

  test('the watchdog script names the same states and actions as the TypeScript that reads it', () => {
    const text = readFileSync(join(REPO, 'host', 'wsl', 'watchdog.ps1'), 'utf8');
    for (const s of wslhost.WATCHDOG.states) expect(text).toContain(`'${s}'`);
    for (const a of wslhost.WATCHDOG_ACTIONS) expect(text).toContain(`Fired '${a}'`);
  });

  test('without the watchdog only the boot script is written', () => {
    cfg.wsl.watchdog = false;
    expect(wslhost.scripts(cfg, 'Ubuntu').map((s) => s.name)).toEqual(['boot.ps1']);
  });

  test('[wsl] values are checked before they reach a script', () => {
    expect(problems(undefined, { wsl__vhds: ['E:/no.vhd'] })).toContain('[wsl] vhds must be a list');
    expect(problems(undefined, { wsl__mounts: ['/srv/my media'] })).toContain('[wsl] mounts must be a list');
    expect(problems(undefined, { wsl__retire_tasks: ["\\x\\it's"] })).toContain('[wsl] retire_tasks');
    expect(problems(undefined, { wsl__retire_tasks: ['\\Homelab\\Homelab Boot'] })).toBe('');
  });
});

describe('ensure', () => {
  test('a new host gets both scripts and both tasks in one call, at Windows startup and every 2 min', async () => {
    await wslhost.ensure(cfg, new Plan(false));
    expect(readFileSync(data('boot.ps1'), 'utf8')).toContain("$Distro = 'Ubuntu-24.04'");
    expect(existsSync(data('watchdog.ps1'))).toBe(true);
    expect(registers().length).toBe(1);
    const call = registers()[0] ?? '';
    expect(call).toContain('-AtStartup');
    expect(call).toContain('-RepetitionInterval (New-TimeSpan -Minutes 2)');
    expect(call).toContain('-LogonType S4U -RunLevel Highest');
    expect(call).not.toContain('Unregister-ScheduledTask');
    expect(OUT.warnings).toEqual([]);
  });

  test('a host that has it all as wanted changes nothing', async () => {
    await wslhost.ensure(cfg, new Plan(false));
    calls = [];
    OUT.changes = [];
    listed.tasks = [
      ours(wslhost.BOOT_TASK, 'boot.ps1', 'MSFT_TaskBootTrigger'),
      ours(wslhost.WATCHDOG_TASK, 'watchdog.ps1', 'MSFT_TaskTimeTrigger', 'Ready'),
    ];
    await wslhost.ensure(cfg, new Plan(false));
    expect(registers()).toEqual([]);
    expect(changes()).toEqual([]);
  });

  test('a dry run shows the scripts, the tasks, and every hand-made one it retires, changing nothing', async () => {
    cfg.wsl.retire_tasks = ['\\Homelab\\Homelab Boot'];
    cfg.wsl.retire_files = ['D:\\homelab\\scripts\\boot-check.sh'];
    mkdirSync(join(tmp, 'mnt', 'd', 'homelab', 'scripts'), { recursive: true });
    writeFileSync(join(tmp, 'mnt', 'd', 'homelab', 'scripts', 'boot.ps1'), 'old');
    writeFileSync(join(tmp, 'mnt', 'd', 'homelab', 'scripts', 'boot-check.sh'), 'old');
    listed.tasks = [OLD_BOOT];
    await wslhost.ensure(cfg, new Plan(true));
    expect(changes()).toEqual([
      'write C:\\ProgramData\\agentlab\\boot.ps1',
      'write C:\\ProgramData\\agentlab\\watchdog.ps1',
      'register the \\agentlab\\agentlab-boot task for Ubuntu-24.04 (at Windows startup; runs ' +
        'C:\\ProgramData\\agentlab\\boot.ps1)',
      'register the \\agentlab\\agentlab-watchdog task (every 2 min; runs C:\\ProgramData\\agentlab\\watchdog.ps1)',
      'start \\agentlab\\agentlab-boot and wait up to 3 min for its keepalive, so WSL stays up while the old tasks go',
      'disable, stop and remove the \\Homelab\\Homelab Boot task (running; runs D:\\homelab\\scripts\\boot.ps1)',
      'keep D:\\homelab\\scripts\\boot.ps1 as D:\\homelab\\scripts\\boot.ps1.retired',
      'keep D:\\homelab\\scripts\\boot-check.sh as D:\\homelab\\scripts\\boot-check.sh.retired',
    ]);
    expect(OUT.messages.join('\n')).toContain("+$Mounts = @('/srv/media')");
    expect(registers()).toEqual([]);
    expect(existsSync(data('boot.ps1'))).toBe(false);
  });

  test('the old tasks go only after agentlab-boot keeps WSL up, and their scripts are kept as .retired', async () => {
    cfg.wsl.retire_tasks = ['\\Homelab\\Homelab Boot'];
    const scripts = join(tmp, 'mnt', 'd', 'homelab', 'scripts');
    mkdirSync(scripts, { recursive: true });
    writeFileSync(join(scripts, 'boot.ps1'), 'old');
    listed.tasks = [OLD_BOOT];
    reply += 'keepalive up\nremoved \\Homelab\\Homelab Boot\n';
    await wslhost.ensure(cfg, new Plan(false));
    const call = registers()[0] ?? '';
    const order = [
      'Register-ScheduledTask',
      'Start-ScheduledTask',
      'keepalive up',
      'Disable-ScheduledTask',
      'Unregister',
    ];
    const at = order.map((x) => call.indexOf(x));
    expect(at.every((x) => x >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(existsSync(join(scripts, 'boot.ps1'))).toBe(false);
    expect(readFileSync(join(scripts, 'boot.ps1.retired'), 'utf8')).toBe('old');
  });

  test('when the keepalive does not come up the old tasks and scripts stay', async () => {
    cfg.wsl.retire_tasks = ['\\Homelab\\Homelab Boot'];
    const scripts = join(tmp, 'mnt', 'd', 'homelab', 'scripts');
    mkdirSync(scripts, { recursive: true });
    writeFileSync(join(scripts, 'boot.ps1'), 'old');
    listed.tasks = [OLD_BOOT];
    reply += 'keepalive not up\n';
    await wslhost.ensure(cfg, new Plan(false));
    expect(OUT.warnings.join(' ')).toContain('the old tasks stay');
    expect(existsSync(join(scripts, 'boot.ps1'))).toBe(true);
  });

  test('without Windows admin it registers nothing over hand-made tasks and says how', async () => {
    cfg.wsl.retire_tasks = ['\\Homelab\\Homelab Boot'];
    listed = { admin: false, tasks: [OLD_BOOT] };
    await wslhost.ensure(cfg, new Plan(false));
    expect(registers()).toEqual([]);
    expect(OUT.warnings.join(' ')).toContain('opened as administrator');
  });

  test('falling back to sign-in says how to start at boot', async () => {
    reply = 'registered agentlab-boot sign-in\nstarted\n';
    await wslhost.ensure(cfg, new Plan(false));
    expect(OUT.warnings.join(' ')).toContain('administrator');
  });

  test('the distro name is remembered for systemd runs, and without one nothing is registered', async () => {
    await wslhost.ensure(cfg, new Plan(false));
    process.env['WSL_DISTRO_NAME'] = '';
    expect(wslhost.distro(cfg)).toBe('Ubuntu-24.04');
    cfg.data = join(tmp, 'other');
    calls = [];
    await wslhost.ensure(cfg, new Plan(false));
    expect(OUT.warnings.join(' ')).toContain('from a WSL terminal');
    expect(calls).toEqual([]);
  });

  test('turned off, it removes agentlab tasks and scripts', async () => {
    await wslhost.ensure(cfg, new Plan(false));
    cfg.wsl_autostart = false;
    listed.tasks = [ours(wslhost.BOOT_TASK, 'boot.ps1', 'MSFT_TaskBootTrigger')];
    calls = [];
    await wslhost.ensure(cfg, new Plan(false));
    expect(registers().length).toBe(1);
    expect(registers()[0]).toContain("Unregister-ScheduledTask -TaskPath '\\agentlab\\' -TaskName 'agentlab-boot'");
    expect(existsSync(data('boot.ps1'))).toBe(false);
  });

  test('not WSL does nothing', async () => {
    spyOn(wslhost.host, 'isWsl').mockReturnValue(false);
    await wslhost.ensure(cfg, new Plan(false));
    expect(calls).toEqual([]);
  });
});

describe('the watchdog as the host reads it', () => {
  test('its saved state is one its machine names', () => {
    expect(wslhost.watchdogState('missing 2\n')).toEqual({ state: 'missing', misses: 2 });
    expect(wslhost.watchdogState(undefined)).toEqual({ state: 'ok', misses: 0 });
    expect(() => wslhost.watchdogState('frozen 1')).toThrow(IllegalStateError);
  });

  test('one event per line; a half-written or foreign line is skipped', () => {
    const line = { at: '2026-12-05T10:00:00Z', kind: 'watchdog', action: 'restart', reason: 'no answer' };
    const text = `${JSON.stringify(line)}\n{"at":"x","kind":"watchdog","action":"dance","reason":""}\n{"at":`;
    expect(wslhost.watchdogEvents(text)).toEqual([line as wslhost.WatchdogEvent]);
  });

  test('the events file is on the Windows side, where it outlives a WSL restart', () => {
    expect(wslhost.WATCHDOG_EVENTS).toBe('/mnt/c/ProgramData/agentlab/watchdog.jsonl');
  });
});
